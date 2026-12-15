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
