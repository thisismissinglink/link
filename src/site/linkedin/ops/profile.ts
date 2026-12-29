import { LinkError } from "../../../errors.js";
import type { SiteOperation } from "../../contracts.js";
import {
  type JsonRecord,
  VOYAGER_HEADERS,
  asArray,
  asRecord,
  assertStatus,
  cloneHeaders,
  extractElements,
  imageURL,
  indexIncluded,
  normalizePost,
  numProp,
  optEnum,
  optInt,
  optString,
  pagingInfo,
  parseJSON,
  reqSlug,
  resolveRef,
  strProp,
  textOf,
} from "../common.js";

const PROFILE_DECORATION_ID =
  "com.linkedin.voyager.dash.deco.identity.profile.FullProfileWithEntities-93";
const CONTACT_QUERY_ID = "voyagerIdentityDashProfiles.b5c27c04968c409fc0ed3546575b9b7a";

const SECTION_TYPES: Readonly<Record<string, string>> = {
  experience: "com.linkedin.voyager.dash.identity.profile.Position",
  education: "com.linkedin.voyager.dash.identity.profile.Education",
  skills: "com.linkedin.voyager.dash.identity.profile.Skill",
  certifications: "com.linkedin.voyager.dash.identity.profile.Certification",
  projects: "com.linkedin.voyager.dash.identity.profile.Project",
  languages: "com.linkedin.voyager.dash.identity.profile.Language",
  volunteering: "com.linkedin.voyager.dash.identity.profile.VolunteerExperience",
  publications: "com.linkedin.voyager.dash.identity.profile.Publication",
  honors: "com.linkedin.voyager.dash.identity.profile.Honor",
  courses: "com.linkedin.voyager.dash.identity.profile.Course",
  organizations: "com.linkedin.voyager.dash.identity.profile.Organization",
  patents: "com.linkedin.voyager.dash.identity.profile.Patent",
  "test-scores": "com.linkedin.voyager.dash.identity.profile.TestScore",
  recommendations: "com.linkedin.voyager.dash.identity.profile.Recommendation",
};

function findProfileEntity(
  payload: JsonRecord,
  byUrn: Record<string, JsonRecord>,
): JsonRecord | null {
  for (const raw of extractElements(payload, byUrn)) {
    const el = asRecord(raw);
    if (el && (el.publicIdentifier || el.firstName || el.lastName)) {
      return el;
    }
  }
  for (const raw of asArray(payload.included)) {
    const inc = asRecord(raw);
    if (inc?.$type === "com.linkedin.voyager.dash.identity.profile.Profile") {
      return inc;
    }
  }
  return null;
}

function extractLocation(profile: JsonRecord, byUrn: Record<string, JsonRecord>): string {
  const geoLocation = asRecord(profile.geoLocation);
  if (geoLocation) {
    const geoRef = geoLocation["*geo"]
      ? asRecord(resolveRef(geoLocation["*geo"], byUrn))
      : asRecord(geoLocation.geo);
    if (geoRef) {
      const name =
        textOf(geoRef.defaultLocalizedName) ||
        textOf(geoRef.defaultLocalizedNameWithoutCountryName);
      if (name) return name;
    }
  }
  return textOf(profile.locationName) || textOf(profile.geoLocationName);
}

function extractCollection<T>(
  payload: JsonRecord,
  typeName: string,
  mapper: (ent: JsonRecord) => T,
): T[] {
  const out: T[] = [];
  for (const raw of asArray(payload.included)) {
    const inc = asRecord(raw);
    if (inc?.$type === typeName) {
      out.push(mapper(inc));
    }
  }
  return out;
}

const PROFILE_URN_DECORATION_ID = "com.linkedin.voyager.dash.deco.identity.profile.FullProfile-77";

function isProfileUrn(value: string): boolean {
  return /^urn:li:fsd_profile:[A-Za-z0-9_-]{4,128}$/.test(value);
}

function reqSlugOrUrn(params: Record<string, unknown>, key: string): string {
  const raw = typeof params[key] === "string" ? params[key].trim() : "";
  if (isProfileUrn(raw)) return raw;
  return reqSlug(params, key);
}

export const profileOperations: SiteOperation[] = [
  {
    name: "profile.get",
    auth: "pool",
    description: "Fetch a member profile by public identifier slug or urn:li:fsd_profile: URN.",
    buildRequest(params, ctx) {
      const target = reqSlugOrUrn(params, "slug");
      if (isProfileUrn(target)) {
        const query: Record<string, string> = { decorationId: PROFILE_URN_DECORATION_ID };
        return {
          method: "GET",
          url: `${ctx.baseUrl}/voyager/api/identity/dash/profiles/${encodeURIComponent(target)}`,
          query,
          headers: cloneHeaders(VOYAGER_HEADERS),
        };
      }
      const query: Record<string, string> = {
        q: "memberIdentity",
        memberIdentity: target,
        decorationId: PROFILE_DECORATION_ID,
      };
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/identity/dash/profiles`,
        query,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      assertStatus(res);
      const target = reqSlugOrUrn(params, "slug");
      const origin = ctx.baseUrl.replace(/\/+$/, "");
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);
      const profile = findProfileEntity(payload, byUrn) ?? asRecord(payload.data);
      if (!profile || (!profile.publicIdentifier && !profile.firstName && !profile.lastName && !profile.entityUrn)) {
        throw new LinkError("not_found", `profile '${target}' not found`);
      }

      const firstName = textOf(profile.firstName);
      const lastName = textOf(profile.lastName);
      const publicId = strProp(profile, "publicIdentifier") || (isProfileUrn(target) ? "" : target);
      const urn = strProp(profile, "entityUrn") || (isProfileUrn(target) ? target : "");

      let industry = "";
      if (profile["*industry"]) {
        const indObj = asRecord(resolveRef(profile["*industry"], byUrn));
        if (indObj) industry = textOf(indObj.name);
      } else if (profile.industryName) {
        industry = textOf(profile.industryName);
      }

      const positions = extractCollection(
        payload,
        "com.linkedin.voyager.dash.identity.profile.Position",
        (p) => ({
          title: textOf(p.title),
          company: textOf(p.companyName),
          location: textOf(p.locationName),
          description: textOf(p.description),
          date_range: p.dateRange ?? null,
        }),
      );

      const educations = extractCollection(
        payload,
        "com.linkedin.voyager.dash.identity.profile.Education",
        (ed) => ({
          school: textOf(ed.schoolName),
          degree: textOf(ed.degreeName),
          field_of_study: textOf(ed.fieldOfStudy),
          date_range: ed.dateRange ?? null,
        }),
      );

      const skills = extractCollection(
        payload,
        "com.linkedin.voyager.dash.identity.profile.Skill",
        (sk) => textOf(sk.name),
      );

      const profilePicture = asRecord(profile.profilePicture);

      return {
        urn,
        slug: publicId,
        first_name: firstName,
        last_name: lastName,
        full_name: `${firstName} ${lastName}`.trim(),
        headline: textOf(profile.headline),
        summary: textOf(profile.summary),
        location: extractLocation(profile, byUrn),
        industry,
        profile_url: publicId ? `${origin}/in/${publicId}/` : "",
        avatar_url: imageURL(profilePicture?.displayImageReference),
        positions,
        educations,
        skills,
      };
    },
  },
  {
    name: "profile.details",
    auth: "pool",
    description:
      "Fetch a specific section of a member profile (experience, education, skills, certifications, projects, languages, volunteering, publications, honors, courses, organizations, patents, test-scores, recommendations).",
    buildRequest(params, ctx) {
      const slug = reqSlug(params, "slug");
      optEnum(params, "section", SECTION_TYPES, SECTION_TYPES.experience ?? "");
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/identity/dash/profiles`,
        query: {
          q: "memberIdentity",
          memberIdentity: slug,
          decorationId: PROFILE_DECORATION_ID,
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const slug = reqSlug(params, "slug");
      const section = (optString(params, "section", 40) ?? "experience").toLowerCase();
      const targetType = optEnum(params, "section", SECTION_TYPES, SECTION_TYPES.experience ?? "");
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);
      const profile = findProfileEntity(payload, byUrn);
      if (!profile) {
        throw new LinkError("not_found", `profile '${slug}' not found`);
      }

      const items = extractCollection(payload, targetType, (ent) => ({
        urn: strProp(ent, "entityUrn"),
        title: textOf(ent.title) || textOf(ent.name) || textOf(ent.schoolName),
        subtitle:
          textOf(ent.companyName) ||
          textOf(ent.authority) ||
          textOf(ent.degreeName) ||
          textOf(ent.publisher) ||
          textOf(ent.proficiency),
        description: textOf(ent.description) || textOf(ent.recommendationText),
        date_range: ent.dateRange ?? null,
        url: strProp(ent, "url"),
      }));

      return { slug, section, items, count: items.length };
    },
  },
  {
    name: "profile.contact",
    auth: "pool",
    description: "Fetch contact information for a member profile via Voyager GraphQL.",
    buildRequest(params, ctx) {
      const slug = reqSlug(params, "slug");
      return {
        method: "GET",
        url:
          `${ctx.baseUrl}/voyager/api/graphql?includeWebMetadata=true` +
          `&variables=(memberIdentity:${encodeURIComponent(slug)})` +
          `&queryId=${CONTACT_QUERY_ID}`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const slug = reqSlug(params, "slug");
      const payload = parseJSON(res.body);
      let data = asRecord(payload.data) ?? payload;

      for (const raw of asArray(payload.included)) {
        const inc = asRecord(raw);
        if (
          inc &&
          (inc.emailAddress || inc.phoneNumbers || inc.websites || inc.twitterHandles)
        ) {
          data = inc;
          break;
        }
      }

      const phones: Array<{ number: string; type: unknown }> = [];
      for (const raw of asArray(data.phoneNumbers)) {
        const ph = asRecord(raw);
        if (ph?.number) {
          phones.push({ number: String(ph.number), type: ph.type ?? "" });
        }
      }

      const websites: Array<{ url: string; category: unknown }> = [];
      for (const raw of asArray(data.websites)) {
        const w = asRecord(raw);
        if (w?.url) {
          const typeObj = asRecord(w.type);
          websites.push({
            url: String(w.url),
            category: typeObj?.category ?? (typeof w.type === "string" ? w.type : ""),
          });
        }
      }

      const twitters: string[] = [];
      for (const raw of asArray(data.twitterHandles)) {
        const tw = asRecord(raw);
        if (tw?.name) twitters.push(String(tw.name));
      }

      return {
        slug,
        email: strProp(data, "emailAddress"),
        phones,
        websites,
        twitter_handles: twitters,
        address: strProp(data, "address"),
        birth_date: data.birthDateOn ?? null,
        connected_at: numProp(data, "connectedAt"),
      };
    },
  },
  {
    name: "profile.network_info",
    auth: "pool",
    description: "Fetch follower count, connection count, and connection distance for a profile.",
    buildRequest(params, ctx) {
      const slug = reqSlug(params, "slug");
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/identity/profiles/${encodeURIComponent(slug)}/networkinfo`,
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const slug = reqSlug(params, "slug");
      const payload = parseJSON(res.body);
      const data = asRecord(payload.data) ?? payload;
      const distance = asRecord(data.distance);
      return {
        slug,
        followers_count: numProp(data, "followersCount"),
        connections_count: numProp(data, "connectionsCount"),
        followable: data.followable === true,
        following: data.following === true,
        distance: strProp(distance, "value"),
      };
    },
  },
  {
    name: "profile.skills",
    auth: "pool",
    description: "List skills for a member profile.",
    buildRequest(params, ctx) {
      const slug = reqSlug(params, "slug");
      const count = optInt(params, "count", 50, 1, 100);
      const start = optInt(params, "start", 0, 0, 1000);
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/identity/profiles/${encodeURIComponent(slug)}/skills`,
        query: { count: String(count), start: String(start) },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params) {
      assertStatus(res);
      const slug = reqSlug(params, "slug");
      const count = optInt(params, "count", 50, 1, 100);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items: Array<{ urn: string; name: string }> = [];
      for (const raw of extractElements(payload, byUrn)) {
        const sk = asRecord(raw);
        if (sk?.name) {
          items.push({ urn: strProp(sk, "entityUrn"), name: textOf(sk.name) });
        }
      }

      const paging = pagingInfo(payload, start, count);
      return { slug, items, start: paging.start, count: items.length, total: paging.total };
    },
  },
  {
    name: "profile.posts",
    auth: "pool",
    description: "List recent posts authored by a member profile.",
    buildRequest(params, ctx) {
      const slug = reqSlug(params, "slug");
      const count = optInt(params, "count", 10, 1, 30);
      const start = optInt(params, "start", 0, 0, 1000);
      return {
        method: "GET",
        url: `${ctx.baseUrl}/voyager/api/identity/profileUpdatesV2`,
        query: {
          q: "memberShareFeed",
          moduleKey: "member-shares:phone",
          profileId: slug,
          count: String(count),
          start: String(start),
        },
        headers: cloneHeaders(VOYAGER_HEADERS),
      };
    },
    parseResponse(res, params, ctx) {
      assertStatus(res);
      const slug = reqSlug(params, "slug");
      const count = optInt(params, "count", 10, 1, 30);
      const start = optInt(params, "start", 0, 0, 1000);
      const payload = parseJSON(res.body);
      const byUrn = indexIncluded(payload);

      const items = [];
      for (const raw of extractElements(payload, byUrn)) {
        const post = normalizePost(raw, byUrn, ctx.baseUrl);
        if (post) items.push(post);
      }

      const paging = pagingInfo(payload, start, count);
      return { slug, items, start: paging.start, count: items.length, total: paging.total };
    },
  },
];
