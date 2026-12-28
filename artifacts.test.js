import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DittoArtifacts } from "@heyditto/sdk/artifacts";

const uri = "https://music.example/callback";
const app = () => new DittoArtifacts("studio", uri);
const grant = {access_token:"example",expires_in:3600,token_type:"Bearer",scope:"openid artifacts:app"};
const callback = p => uri + "?code=once&state=" + p.state;
const file = {title:"Bass",format:"music.omnisynth.loop",data:{bpm:136}};

test("binds state, callback, PKCE and grant before accessing private files", async t => {
  const files = app(), pending = await files.beginSignIn();
  const auth = new URL(pending.url);
  assert.equal(auth.searchParams.get("scope"),grant.scope);
  assert.equal(auth.searchParams.get("code_challenge"),createHash("sha256").update(pending.verifier).digest("base64url"));
  const calls = [];
  t.mock.method(globalThis,"fetch",async (url,init) => {
    calls.push({url,init});
    if (url.endsWith("/token")) {
      assert.equal(init.body.get("code_verifier"),pending.verifier);
      return Response.json(grant);
    }
    if (init.method === "DELETE") return new Response(null,{status:204});
    if (url.endsWith("/shares/shared")) return Response.json(file);
    if (url.endsWith("/shares")) return Response.json({...file,id:"2",shareId:"shared"});
    if (url.endsWith("/files") && init.method === "GET") return Response.json({items:[]});
    return Response.json({...file,id:"1"});
  });
  await assert.rejects(files.save(file),{status:401});
  for (const bad of [callback(pending)+"x", callback(pending)+"&code=x", callback(pending).replace("music.example","fraud.example")])
    await assert.rejects(files.finishSignIn(pending,bad));
  await assert.rejects(files.finishSignIn({...pending,createdAt:0},callback(pending)));
  assert.equal(calls.length,0);
  await files.finishSignIn(pending,callback(pending));
  assert.deepEqual(await files.list(),[]);
  await files.save({...file,visibility:"public"});
  assert.deepEqual(JSON.parse(calls.at(-1).init.body),file);
  await assert.rejects(files.open("../token"));
  assert.deepEqual(await files.open("1"),{...file,id:"1"});
  assert.equal((await files.share(file)).shareId,"shared");
  assert.deepEqual(JSON.parse(calls.at(-1).init.body),{...file,visibility:"unlisted",allowRemix:true});
  await files.revoke("shared");
  assert.equal(calls.at(-1).init.headers.get("Authorization"),"Bearer example");
  assert.deepEqual(await files.readShare("shared"),file);
  assert.equal(calls.at(-1).init.headers,undefined);
  assert.ok(calls.every(c=>c.init.credentials==="omit" && c.init.redirect==="error"));
  files.signOut();
  await assert.rejects(files.list(),{status:401});
});

test("identity alone and stale responses cannot start a Files session",async t=>{
  const files=app(), p=await files.beginSignIn();
  t.mock.method(globalThis,"fetch",async()=>Response.json({...grant,scope:"openid"}));
  await assert.rejects(files.finishSignIn(p,callback(p)));
  assert.equal(files.signedIn,false);
  globalThis.fetch.mock.mockImplementation(async()=>Response.json(grant));
  const result=files.finishSignIn(p,callback(p));
  files.signOut();
  await assert.rejects(result);
  assert.equal(files.signedIn,false);
});

test("do not retry successful writes when sign-out races the response",async t=>{
  const files=app(), p=await files.beginSignIn();
  t.mock.method(globalThis,"fetch",async url=>{
    if(url.endsWith("/token")) return Response.json(grant);
    files.signOut();
    return Response.json({...file,id:"2",shareId:"shared"});
  });
  await files.finishSignIn(p,callback(p));
  await assert.rejects(files.share(file),{committed:true});
  assert.equal(files.signedIn,false);
});

test("typed collections separate private saves, unlisted links and anonymous reads", async t => {
  const client = app();
  const pending = await client.beginSignIn();
  const doc = {title:"Notes",format:"example.notes.v1",data:{text:"Hello"}};
  let published = false;
  let requests = 0;
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    requests++;
    if (url.endsWith("/token")) return Response.json(grant);
    if (url.endsWith("/shares/link") && init.method !== "DELETE") {
      assert.equal(init.headers,undefined);
      return published ? Response.json({...doc,clientId:"studio"}) : new Response(null,{status:404});
    }
    assert.equal(init.headers.get("Authorization"),"Bearer example");
    if (init.method === "DELETE") { published=false; return new Response(null,{status:204}); }
    if (url.endsWith("/shares")) {
      assert.equal(JSON.parse(init.body).visibility,"unlisted");
      published=true;
      return Response.json({...doc,id:"two",shareId:"link"});
    }
    if (init.method==="POST") assert.deepEqual(JSON.parse(init.body),doc);
    if (url.endsWith("/files") && init.method==="GET") return Response.json({items:[{...doc,id:"one"},{...file,id:"two"}]});
    return Response.json({...doc,id:"one"});
  });
  const valid = data => typeof data?.text==="string";
  const notes = client.collection(doc.format,valid);
  await client.finishSignIn(pending,callback(pending));
  await notes.save(doc.title,doc.data);
  assert.equal(published,false);
  assert.deepEqual(await notes.open("one"),doc);
  assert.equal((await notes.list()).length,1);
  const before=requests;
  assert.throws(()=>notes.save("bad",{}));
  assert.throws(()=>notes.save("big",{text:"é".repeat(524288)}));
  await assert.rejects(notes.readLink("https://example.org/link"));
  assert.equal(requests,before);
  const edition=await notes.publish(doc.title,doc.data);
  const guest=app().collection(doc.format,valid);
  assert.deepEqual(await guest.readLink(edition.url),doc);
  await assert.rejects(new DittoArtifacts("other",uri).collection(doc.format,valid).readLink(edition.url),/app/);
  await assert.rejects(app().collection("example.other",valid).readLink(edition.url),/format/);
  await notes.revoke(edition.shareId);
  await assert.rejects(guest.readLink(edition.url),{status:404});
});

test("updates a published page without changing its link", async t => {
  const files = app(), p = await files.beginSignIn();
  const calls = [];
  let status = 200, shareId = "link";
  t.mock.method(globalThis,"fetch",async (url,init) => {
    if (url.endsWith("/token")) return Response.json(grant);
    calls.push({url,init});
    if (status !== 200) return new Response(null,{status});
    if (init.method === "POST") return Response.json({...file,id:"one",shareId}); // a server without revisions
    return Response.json({title:file.title,format:file.format,id:"one",shareId,revision:2,updatedAt:"2026-12-28T00:00:00Z"});
  });
  await assert.rejects(files.updateShare("link",file),{status:401});
  assert.equal(calls.length,0);
  await files.finishSignIn(p,callback(p));
  const page = await files.share(file);
  assert.equal(page.revision,undefined);
  const next = await files.updateShare(page.shareId,{...file,ifRevision:1,visibility:"public"});
  assert.deepEqual([next.id,next.shareId,next.revision],["one","link",2]);
  assert.equal(calls.at(-1).init.method,"PUT");
  assert.ok(calls.at(-1).url.endsWith("/app-artifacts/v1/shares/link"));
  assert.deepEqual(JSON.parse(calls.at(-1).init.body),{...file,ifRevision:1});
  await files.updateShare("link",file);
  assert.deepEqual(JSON.parse(calls.at(-1).init.body),file);

  const before = calls.length;
  await assert.rejects(files.updateShare("../files",file));
  await assert.rejects(files.updateShare("link",{...file,ifRevision:0}));
  assert.equal(calls.length,before);

  const loops = files.collection(file.format,d=>typeof d.bpm==="number");
  const edition = await loops.publish(file.title,file.data);
  const changed = await loops.update(edition.shareId,"Bass 2",{bpm:140},{ifRevision:2});
  assert.equal(changed.url,edition.url);
  assert.deepEqual(JSON.parse(calls.at(-1).init.body),{title:"Bass 2",format:file.format,data:{bpm:140},ifRevision:2});
  await assert.rejects(loops.update("link","bad",{}),TypeError);

  shareId = "elsewhere";
  await assert.rejects(files.updateShare("link",file),/link/);
  for (status of [404,409]) await assert.rejects(files.updateShare("link",file),{status});
  assert.equal(files.signedIn,true);
});
