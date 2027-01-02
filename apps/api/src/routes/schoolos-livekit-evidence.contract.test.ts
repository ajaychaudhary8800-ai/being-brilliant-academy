import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
const get=(name:string)=>readFile(new URL(name,import.meta.url),"utf8");

test("LiveKit evidence endpoint preserves unparsed signed provider body",async()=>{
 const app=await get("../server.ts"),route=await get("./schoolos-livekit-evidence.ts");
 assert.match(app,/express\.raw\(\{type:"application\/webhook\+json",limit:"64kb"\}\)/);
 assert.ok(app.indexOf('express.raw({type:"application/webhook+json",limit:"64kb"})')<
  app.indexOf('app.use(express.json({ limit: "15mb" }))'));
 assert.match(route,/Buffer\.isBuffer\(req\.body\)/);
 assert.match(route,/ingestSchoolOSLiveKitEvidence\(req\.body,req\.header\("authorization"\)\)/);
 assert.match(route,/homeOrganizationId!=="org_default"/);
 assert.doesNotMatch(route,/consumeSchoolOSUsage|grantSchoolOSPaidQuoteCredits/);
});
test("PostgreSQL refuses tampering with immutable provider event evidence",async()=>{
 const migration=await get("../../prisma/migrations/20261019050000_schoolos_livekit_signed_events/migration.sql");
 assert.match(migration,/UNIQUE INDEX "SchoolOSLiveKitEvent_providerEventId_key"/);
 assert.match(migration,/schoolos_livekit_evidence_guard_fn/);
 assert.match(migration,/SCHOOLOS_LIVEKIT_TENANT_MISMATCH/);
 assert.match(migration,/SCHOOLOS_LIVEKIT_EVIDENCE_IMMUTABLE/);
 assert.match(migration,/SCHOOLOS_LIVEKIT_PARTICIPANT_MISMATCH/);
});

test("signed callback reaches provider verification before broad platform session guards",async()=>{
 const app=await get("../server.ts"),route=await get("./schoolos-livekit-evidence.ts");
 const early='app.use("/api/v1", onlyPaths(["/platform/schoolos/livekit/webhook"], schoolOSLiveKitEvidence));';
 const organizations='app.use("/api/v1", onlyPaths(["/platform", "/organization"], organizations));';
 const features='app.use("/api/v1", onlyPaths(["/platform/schoolos"], schoolOSFeatures));';
 const review='app.use("/api/v1",onlyPaths(["/platform/schoolos/video-evidence","/platform/schoolos/video-reviews","/platform/schoolos/video-zero-release"],schoolOSLiveKitEvidence));';
 for(const mount of [early,organizations,features,review])assert.ok(app.includes(mount),mount);
 assert.ok(app.indexOf('express.raw({type:"application/webhook+json",limit:"64kb"})')<app.indexOf(early));
 assert.ok(app.indexOf(early)<app.indexOf(organizations));
 assert.ok(app.indexOf(early)<app.indexOf(features));
 assert.ok(app.indexOf(review)>app.indexOf(organizations));
 assert.equal(app.split(early).length,2);
 assert.match(route,/router\.post\("\/platform\/schoolos\/livekit\/webhook",async\(req,res\)=>/);
 const guardedPaths=route.split("\n").filter(line=>/router\.(get|post)\("\/platform\/schoolos\/video-/.test(line));
 assert.equal(guardedPaths.length,6);
 for(const line of guardedPaths)assert.match(line,/,requireAuth,/);
});
