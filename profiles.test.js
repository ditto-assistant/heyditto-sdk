import { test } from "node:test";
import assert from "node:assert/strict";
import { DittoProfiles } from "@heyditto/sdk/profiles";
import { DittoArtifacts } from "@heyditto/sdk/artifacts";

test("anonymous public projection validates attribution and omits private fields", async t => {
  const body = {handle:"Studio",bio:"Live",links:[{title:"Set",url:"https://music.example/set"}]};
  let result = Response.json({...body,email:"private",uid:"internal"});
  t.mock.method(globalThis,"fetch",async (url, init) => {
    assert.equal(url,"https://api.heyditto.ai/app-artifacts/v1/profiles/studio");
    assert.equal(init.credentials,"omit");
    assert.equal(init.redirect,"error");
    assert.equal(init.headers,undefined);
    return result;
  });
  assert.deepEqual(await DittoProfiles.get("@Studio"),{...body,handle:"studio"});
  assert.equal(DittoProfiles.url("Studio"),"https://share.heyditto.ai/@studio");
  for (const bad of ["..","a/b","bad?","@","a\u202eb"]) assert.throws(()=>DittoProfiles.url(bad));
  result = Response.json({...body,handle:"other"});
  await assert.rejects(DittoProfiles.get("studio"),/Unexpected creator/);
  result = Response.json({...body,links:[{title:"Set",url:"javascript:alert(1)"}]});
  await assert.rejects(DittoProfiles.get("studio"));
  result = new Response(null,{status:404});
  assert.equal(await DittoProfiles.get("studio"),null);
  result = new Response(null,{status:503});
  await assert.rejects(DittoProfiles.get("studio"),/503/);
});

test("only opt-in sign-in requests profile and resolves preferred_username",async t=>{
  const uri = "https://music.example/callback";
  await assert.rejects(new DittoArtifacts("music",uri).myHandle(), /Enable profile/);
  const files = new DittoArtifacts("music",uri,{profile:true});
  const pending = await files.beginSignIn();
  const scope = new URL(pending.url).searchParams.get("scope");
  assert.equal(scope,"openid artifacts:app profile");
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    if (url==="https://api.heyditto.ai/token")
      return Response.json({scope,access_token:"example",expires_in:120,token_type:"Bearer"});
    assert.equal(url,"https://api.heyditto.ai/userinfo");
    assert.equal(init.headers.get("Authorization"),"Bearer example");
    return Response.json({preferred_username:"Studio",sub:"internal"});
  });
  await files.finishSignIn(pending,uri+"?code=ok&state="+pending.state);
  assert.equal(await files.myHandle(),"studio");
  assert.equal(DittoProfiles.fromUserInfo({name:"stage"}),null);
  files.signOut();
  await assert.rejects(files.myHandle(),/401/);
});
