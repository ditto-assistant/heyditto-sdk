import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import {
  createEncryptedRecords,
  createHttpTransport,
  createPrfPasskey,
  decodeBase64URL,
  encodeBase64URL,
  evaluatePasskeyPrf,
  mintSovereignPartnerToken,
  normalizePrfBytes,
  PasskeyPrfError,
  RelayHttpError,
  sovereignSubjectId,
  VaultError,
  vaultRpId,
  verifySovereignPartnerToken,
} from "./dist/sovereign.js";
import {
  createMemoryDeviceStore,
  createMemoryRelay,
} from "./dist/sovereign-testing.js";
import { fromB64, fromHex, toB64, toHex, utf8 } from "./dist/sovereign/bytes.js";
import {
  namespaceId,
  deriveRecoveryKek,
  deriveRootKeys,
  epochKeybagInfo,
  epochRecoveryInfo,
  hpkeOpen,
  hpkeSeal,
  rootWrapAAD,
  unwrapRoot,
  wrapRoot,
} from "./dist/sovereign/crypto.js";
import { decodeEnvelope, envelopeAAD, newSenderState, OP_DELTA_BATCH, sealEnvelope } from "./dist/sovereign/dse1.js";
import { passkeysMessage } from "./dist/sovereign/passkeys.js";

function randomBytes(len) {
  const buf = new Uint8Array(new ArrayBuffer(len));
  crypto.getRandomValues(buf);
  return buf;
}

/**
 * Install a deterministic in-memory WebAuthn PRF mock on globalThis for Node tests.
 * Each created credential gets a random 32-byte PRF secret per credentialId.
 */
function installMockWebAuthn(hostname) {
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  const prevNavigator = globalThis.navigator;

  const credentials = new Map(); // credId -> { rpId, secret }
  let activeCredId = null;

  async function evalPrf(secret, salt) {
    const key = await crypto.subtle.importKey(
      "raw",
      secret,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    return await crypto.subtle.sign("HMAC", key, salt);
  }

  globalThis.location = { protocol: "https:", hostname };
  globalThis.window = { PublicKeyCredential: function PublicKeyCredential() {} };
  const fakeCredentials = {
    async create({ publicKey }) {
      const excluded = new Set(
        (publicKey.excludeCredentials ?? []).map((c) => encodeBase64URL(c.id))
      );
      if (activeCredId && excluded.has(activeCredId)) {
        const err = new DOMException("already registered", "InvalidStateError");
        throw err;
      }
      const rawId = randomBytes(16);
      const id = encodeBase64URL(rawId);
      const secret = randomBytes(32);
      credentials.set(id, { rpId: publicKey.rp.id, secret });
      activeCredId = id;
      const salt = publicKey.extensions?.prf?.eval?.first;
      const first = salt ? await evalPrf(secret, salt) : undefined;
      return {
        rawId: rawId.buffer,
        getClientExtensionResults: () => ({
          prf: { enabled: true, results: first ? { first } : undefined },
        }),
      };
    },
    async get({ publicKey }) {
      const allowed = (publicKey.allowCredentials ?? []).map((c) =>
        encodeBase64URL(c.id)
      );
      const chosen =
        (activeCredId && allowed.includes(activeCredId) ? activeCredId : null) ??
        allowed.find((id) => credentials.has(id));
      if (!chosen) throw new DOMException("no matching cred", "NotAllowedError");
      const entry = credentials.get(chosen);
      if (publicKey.rpId && entry.rpId !== publicKey.rpId) {
        throw new DOMException("rpId mismatch", "NotAllowedError");
      }
      const prfExt = publicKey.extensions?.prf;
      const salt =
        prfExt?.evalByCredential?.[chosen]?.first ?? prfExt?.eval?.first;
      const first = salt ? await evalPrf(entry.secret, salt) : undefined;
      return {
        rawId: decodeBase64URL(chosen).buffer,
        getClientExtensionResults: () => ({
          prf: { results: first ? { first } : undefined },
        }),
      };
    },
  };

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { credentials: fakeCredentials },
  });

  return {
    setActiveCredential(id) {
      activeCredId = id;
    },
    credentials,
    restore() {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevLocation === undefined) delete globalThis.location;
      else globalThis.location = prevLocation;
      if (prevNavigator === undefined) delete globalThis.navigator;
      else
        Object.defineProperty(globalThis, "navigator", {
          configurable: true,
          value: prevNavigator,
        });
    },
  };
}

test("vaultRpId isolates *.heyditto.app and custom domains while sharing *.heyditto.ai", () => {
  assert.equal(vaultRpId("sovereign-chat.heyditto.app"), "sovereign-chat.heyditto.app");
  assert.equal(vaultRpId("other-app.heyditto.app"), "other-app.heyditto.app");
  assert.equal(vaultRpId("usefuse.io"), "usefuse.io");
  assert.equal(vaultRpId("app.usefuse.io"), "app.usefuse.io");
  assert.equal(vaultRpId("localhost"), "localhost");
  assert.equal(vaultRpId("app.heyditto.ai"), "heyditto.ai");
  assert.equal(vaultRpId("heyditto.ai"), "heyditto.ai");
});

test("sovereignSubjectId produces canonical zero-PII app-scoped subject ids", () => {
  assert.equal(
    sovereignSubjectId("sovereign-chat-abc123", "usr_9f2a"),
    "sov:sovereign-chat-abc123:usr_9f2a"
  );
  assert.throws(() => sovereignSubjectId("bad:app", "usr_1"));
  assert.throws(() => sovereignSubjectId("", "usr_1"));
  assert.throws(() => sovereignSubjectId("app-1", ""));
});

test("purely-passkey setup -> save -> inspect zero plaintext -> wipe -> passkey restore -> multi-device sync", async () => {
  const mock = installMockWebAuthn("sovereign-chat.heyditto.app");
  try {
    const uid = sovereignSubjectId("sovereign-chat-demo", "visitor-42");
    const relay = createMemoryRelay(uid);
    const browserAStore = createMemoryDeviceStore();

    const browserA = createEncryptedRecords({
      userId: uid,
      transport: relay.transport,
      collection: "chats",
      store: browserAStore,
      passkey: {
        rpName: "Sovereign Chat",
        displayName: "Sovereign Chat Vault",
        userName: "visitor-42",
      },
    });

    assert.equal(browserA.passkeyAvailable(), true);
    assert.equal(browserA.rpId(), "sovereign-chat.heyditto.app");
    assert.equal(await browserA.state(), "new");

    // 1. Purely-passkey vault creation (NO passphrase!)
    const setup = await browserA.setUp({ passkey: true });
    assert.ok(setup.recoveryCode.length > 10);
    assert.ok(setup.passkeyCredentialId);
    assert.equal(setup.rpId, "sovereign-chat.heyditto.app");
    assert.equal(await browserA.state(), "ready");

    // Keybag has passkey wrap and zero passphrase wrap
    const keybag = await relay.transport.keybag();
    assert.ok(keybag.wrappedPasskeyPrf);
    assert.equal(keybag.wrappedPassphrase, undefined);

    // 2. Save a private AI chat turn
    const secretPhrase = "top-secret-sn47-alpha-strategy-99281";
    await browserA.save({
      id: "chat-1",
      value: {
        title: "Private strategy",
        messages: [
          { role: "user", content: secretPhrase },
          { role: "assistant", content: "Encrypted locally before sync." },
        ],
      },
    });

    // 3. Inspect synced ciphertext — zero plaintext anywhere on the wire or relay
    const inspected = await browserA.inspectRelay();
    assert.equal(inspected.status.enrolled, true);
    assert.equal(inspected.envelopes.length, 1);
    assert.ok(inspected.totalCiphertextBytes > 0);
    const wireDump = JSON.stringify(inspected) + relay.state.wire.join("\n");
    assert.equal(wireDump.includes(secretPhrase), false);
    assert.equal(wireDump.includes("Encrypted locally"), false);
    assert.equal(wireDump.includes(setup.recoveryCode), false);

    // 4. Wipe local storage in Browser A -> state becomes locked -> passkey restores all chats
    await browserA.forgetThisBrowser();
    assert.equal(await browserA.state(), "locked");
    await assert.rejects(() => browserA.list(), (err) => err instanceof VaultError);

    const restored = await browserA.restore({ passkey: true });
    assert.equal(restored.restored, 1);
    assert.equal(await browserA.state(), "ready");
    const afterRestore = await browserA.list();
    assert.equal(afterRestore.length, 1);
    assert.equal(afterRestore[0].value.messages[0].content, secretPhrase);

    // 5. Add a second passkey (multi-passkey DITTO-4967), restore Browser B with passkey #2, sync back to Browser A
    mock.setActiveCredential(null); // simulate second authenticator / hardware key
    const passkeysAfterAdd = await browserA.addPasskey({ name: "YubiKey Backup" });
    assert.equal(passkeysAfterAdd.length, 2);
    const secondCredId = passkeysAfterAdd[1].credentialId;

    mock.setActiveCredential(secondCredId);
    const browserB = createEncryptedRecords({
      userId: uid,
      transport: relay.transport,
      collection: "chats",
      store: createMemoryDeviceStore(),
      passkey: { rpName: "Sovereign Chat" },
    });
    assert.equal(await browserB.state(), "locked");
    const restoredB = await browserB.restore({ passkey: true });
    assert.equal(restoredB.restored, 1);

    await browserB.save({
      id: "chat-2",
      value: { title: "From Browser B", messages: [{ role: "user", content: "cross-browser-sync-ok" }] },
    });

    await browserA.sync();
    const syncedA = await browserA.list();
    assert.equal(syncedA.length, 2);
    assert.ok(syncedA.some((r) => r.id === "chat-2"));

    // 6. Remove passkey #1 using passkey #2
    const remaining = await browserA.removePasskey(setup.passkeyCredentialId);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].credentialId, secondCredId);
  } finally {
    mock.restore();
  }
});

test("createHttpTransport speaks /api/v6/sovereign including PUT /passkeys and surfaces RelayHttpError", async () => {
  const seen = [];
  const transport = createHttpTransport({
    baseUrl: "https://api.heyditto.ai/",
    getToken: () => "tok-123",
    fetch: async (url, init) => {
      seen.push({ url, method: init?.method, auth: init?.headers?.Authorization, body: init?.body });
      if (String(url).endsWith("/passkeys")) {
        return new Response(init?.body, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ code: "sovereign_passkeys_changed" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const payload = {
    version: 1,
    signature: toB64(new Uint8Array(64)),
    passkeys: [
      {
        credentialId: "cred-1",
        rpId: "sovereign-chat.heyditto.app",
        name: "MacBook Touch ID",
        salt: toB64(new Uint8Array(32)),
        wrapped: toB64(new Uint8Array(60)),
        addedAt: 1735700000,
      },
    ],
  };
  const res = await transport.replacePasskeys(payload);
  assert.equal(res.version, 1);
  assert.equal(seen[0].url, "https://api.heyditto.ai/api/v6/sovereign/passkeys");
  assert.equal(seen[0].method, "PUT");
  assert.equal(seen[0].auth, "Bearer tok-123");

  await assert.rejects(
    () => transport.status(),
    (err) => err instanceof RelayHttpError && err.status === 409 && err.code === "sovereign_passkeys_changed"
  );
});

test("Go reference crypto vectors match @heyditto/sdk/sovereign byte-for-byte", async () => {
  const vec = JSON.parse(
    readFileSync(new URL("./test-fixtures/sovereign/go-reference-vectors.json", import.meta.url), "utf8")
  );
  const lfrk = fromB64(vec.lfrk);
  const root = await deriveRootKeys(lfrk, vec.uid);
  assert.equal(toB64(root.identity.publicKey), vec.identityPub);

  const nsHex = await namespaceId(root.metaKey, vec.kgId);
  const nsBytes = fromHex(nsHex);
  assert.equal(toB64(nsBytes), vec.namespaceId);

  const recKek = await deriveRecoveryKek(vec.recoveryCode);
  assert.equal(toB64(recKek), vec.recoveryKek);

  // Verify Go-sealed wrappedRecovery unwraps to the exact LFRK
  const recAad = rootWrapAAD(vec.uid, "recovery", 1);
  const unwrapped = await unwrapRoot(recKek, fromB64(vec.wrappedRecovery), recAad);
  assert.equal(toB64(unwrapped), vec.lfrk);

  // Verify Go-encoded CBOR envelope decodes and matches canonical AAD byte-for-byte
  const goEnv = decodeEnvelope(fromB64(vec.envelope));
  assert.equal(goEnv.userId, vec.uid);
  assert.equal(goEnv.deviceId, vec.deviceId);
  assert.equal(toB64(envelopeAAD(goEnv)), vec.envelopeAad);

  // Verify fresh sealEnvelope round-trip
  const ek = fromB64(vec.epochKey);
  const sender = await newSenderState(ek, vec.uid, nsHex, 1, vec.deviceId);
  const sealedEnv = await sealEnvelope({
    header: {
      userId: vec.uid,
      deviceId: vec.deviceId,
      table: "memory_pairs",
      opKind: OP_DELTA_BATCH,
    },
    sender,
    signingKey: root.identity,
    ops: [{ id: "m1", value: { text: "hello" } }],
  });
  assert.equal(decodeEnvelope(sealedEnv.raw).deviceId, vec.deviceId);
  assert.ok(passkeysMessage(vec.uid, { version: 1, passkeys: [] }).length > 0);
  assert.ok(epochKeybagInfo(vec.uid, nsBytes, 1, vec.deviceId).length > 0);
  assert.ok(epochRecoveryInfo(vec.uid, nsBytes, 1).length > 0);
  // Check HPKE round-trip
  const kp = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const sealed = await hpkeSeal(pubRaw, utf8("info"), utf8("aad"), utf8("secret"));
  const plain = await hpkeOpen({ publicKey: pubRaw, privateKey: kp.privateKey }, sealed, utf8("info"), utf8("aad"));
  assert.equal(new TextDecoder().decode(plain), "secret");
  assert.ok(fromB64(toB64(utf8("ok"))).length === 2);
});

test("mintSovereignPartnerToken and verifySovereignPartnerToken enforce app scope, signature, and expiry", async () => {
  const secret = "partner-oidc-secret-0123456789abcdef";
  const minted = await mintSovereignPartnerToken({
    appId: "sovereign-chat-demo",
    clientSecret: secret,
    externalUserId: "wallet_0xabc123",
    ttlSeconds: 300,
    nowSeconds: 1_800_000_000,
  });
  assert.equal(minted.subjectId, "sov:sovereign-chat-demo:wallet_0xabc123");
  const ok = await verifySovereignPartnerToken(minted.token, {
    appId: "sovereign-chat-demo",
    clientSecret: secret,
    nowSeconds: 1_800_000_100,
  });
  assert.ok(ok);
  assert.equal(ok.sub, "sov:sovereign-chat-demo:wallet_0xabc123");
  assert.equal(ok.ext_sub, "wallet_0xabc123");
  assert.equal(
    await verifySovereignPartnerToken(minted.token, {
      appId: "sovereign-chat-demo",
      clientSecret: "wrong-secret-0123456789abcdef",
      nowSeconds: 1_800_000_100,
    }),
    null
  );
  assert.equal(
    await verifySovereignPartnerToken(minted.token, {
      appId: "sovereign-chat-demo",
      clientSecret: secret,
      nowSeconds: 1_800_001_000,
    }),
    null
  );
});

test("CommonJS require(esm) resolves @heyditto/sdk/sovereign", () => {
  const req = createRequire(import.meta.url);
  const mod = req("./dist/sovereign.js");
  assert.equal(typeof mod.createEncryptedRecords, "function");
  assert.equal(typeof mod.createHttpTransport, "function");
  assert.equal(typeof mod.vaultRpId, "function");
  assert.equal(typeof mod.sovereignSubjectId, "function");
  assert.equal(typeof mod.normalizePrfBytes, "function");
  assert.equal(typeof PasskeyPrfError, "function");
});

test("normalizePrfBytes handles 1Password plain Arrays, cross-realm ArrayBuffers, and subarray views", () => {
  const expected = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);

  // 1Password browser extension returns a plain JS Array of 32 integers (FS-5593)
  const fromArray = normalizePrfBytes(Array.from(expected));
  assert.ok(fromArray instanceof Uint8Array);
  assert.deepEqual(fromArray, expected);

  // Cross-realm ArrayBuffer (different JS realm, fails `instanceof ArrayBuffer`)
  const crossRealmBuf = vm.runInNewContext(`
    const u = new Uint8Array(${JSON.stringify(Array.from(expected))});
    u.buffer;
  `);
  assert.equal(crossRealmBuf instanceof ArrayBuffer, false);
  assert.deepEqual(normalizePrfBytes(crossRealmBuf), expected);

  // Subarray view with non-zero byteOffset
  const padded = new Uint8Array(40);
  padded.fill(0xee);
  padded.set(expected, 4);
  assert.deepEqual(normalizePrfBytes(padded.subarray(4, 36)), expected);
  assert.deepEqual(normalizePrfBytes(new DataView(padded.buffer, 4, 32)), expected);

  // Malformed values return null rather than throwing RangeError
  const sparse = Array.from(expected);
  delete sparse[10];
  for (const bad of [
    null,
    undefined,
    [],
    Array.from(expected.subarray(0, 31)),
    sparse,
    [...Array.from(expected.subarray(0, 31)), 256],
    [...Array.from(expected.subarray(0, 31)), -1],
    [...Array.from(expected.subarray(0, 31)), 1.5],
    new Uint8Array(16),
    new ArrayBuffer(16),
    "not-bytes",
    { 0: 1 },
  ]) {
    assert.equal(normalizePrfBytes(bad), null);
  }
});

test("1Password-compatible PRF flow: plain Array PRF result + shared salt avoids evalByCredential", async () => {
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const creds = new Map();
  let activeId = null;
  const observedGetExtensions = [];

  async function evalPrf(secret, salt) {
    const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, salt)));
  }

  globalThis.window = { PublicKeyCredential: function PublicKeyCredential() {} };
  globalThis.location = { protocol: "https:", hostname: "sovereign-chat.heyditto.app" };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      credentials: {
        async create({ publicKey }) {
          const rawId = randomBytes(16);
          const credId = encodeBase64URL(rawId);
          const secret = randomBytes(32);
          creds.set(credId, { secret });
          activeId = credId;
          const firstArray = await evalPrf(secret, publicKey.extensions.prf.eval.first);
          return {
            id: credId,
            rawId: rawId.buffer,
            getClientExtensionResults: () => ({
              prf: { enabled: true, results: { first: firstArray } },
            }),
          };
        },
        async get({ publicKey }) {
          observedGetExtensions.push(publicKey.extensions.prf);
          // Mirror 1Password Chrome extension bug: reject evalByCredential!
          if (publicKey.extensions?.prf?.evalByCredential) {
            throw new DOMException("Not allowed", "NotAllowedError");
          }
          const allowed = (publicKey.allowCredentials ?? []).map((c) => encodeBase64URL(c.id));
          const chosenId = allowed.includes(activeId) ? activeId : allowed.find((id) => creds.has(id)) ?? activeId;
          const entry = creds.get(chosenId);
          const firstArray = await evalPrf(entry.secret, publicKey.extensions.prf.eval.first);
          return {
            id: chosenId,
            rawId: decodeBase64URL(chosenId).buffer,
            getClientExtensionResults: () => ({
              prf: { results: { first: firstArray } },
            }),
          };
        },
      },
    },
  });

  try {
    const uid = sovereignSubjectId("sovereign-chat-648a8a", "v_1password_test");
    const relay = createMemoryRelay(uid);
    const transport = relay.transport;
    const store = createMemoryDeviceStore();

    const vault = createEncryptedRecords({
      userId: uid,
      transport,
      store,
      collection: "sovereign_chats",
      passkey: { rpName: "Ditto Sovereign Chat", displayName: "Sovereign Chat Vault" },
    });

    // 1. Purely-passkey setup with 1Password plain-Array PRF result
    const setup = await vault.setUp({ passkey: true });
    assert.ok(setup.passkeyCredentialId);
    await vault.save({ id: "t1", value: { title: "1P Chat", messages: [{ role: "user", content: "secret-1p" }] } });

    // 2. Add a 2nd passkey (reuses vault salt so multi-passkey get uses `eval`, not `evalByCredential`)
    const list = await vault.addPasskey({ name: "Backup Passkey" });
    assert.equal(list.length, 2);
    assert.equal(list[0].salt, list[1].salt);

    // 3. Wipe and restore using the 2nd passkey (would fail with NotAllowedError if evalByCredential were sent)
    const secondId = list[1].credentialId;
    activeId = secondId;
    await vault.forgetThisBrowser();
    assert.equal(await vault.state(), "locked");
    const restored = await vault.restore({ passkey: true });
    assert.equal(restored.restored, 1);
    const rows = await vault.list();
    assert.equal(rows[0].value.messages[0].content, "secret-1p");
    assert.ok(observedGetExtensions.length >= 2);
    assert.ok(observedGetExtensions.every((ext) => ext.eval && !ext.evalByCredential));

    // 4. Direct evaluatePasskeyPrf still falls back to evalByCredential when legacy passkeys have distinct salts
    const s1 = randomBytes(32);
    const s2 = randomBytes(32);
    await assert.rejects(
      () =>
        evaluatePasskeyPrf({
          passkeys: [
            { credentialId: list[0].credentialId, salt: s1 },
            { credentialId: list[1].credentialId, salt: s2 },
          ],
          rpId: "sovereign-chat.heyditto.app",
        }),
      (err) => err instanceof PasskeyPrfError && err.code === "cancelled"
    );

    // 5. Direct createPrfPasskey returns Uint8Array even when authenticator returns plain Array
    const created = await createPrfPasskey({
      rpName: "Ditto",
      rpId: "sovereign-chat.heyditto.app",
      userHandle: randomBytes(16),
      userName: "u",
      displayName: "U",
      salt: randomBytes(32),
    });
    assert.equal(created.prfEnabled, true);
    assert.ok(created.prfFirst instanceof Uint8Array);
    assert.equal(created.prfFirst.length, 32);
  } finally {
    globalThis.window = prevWindow;
    globalThis.location = prevLocation;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else delete globalThis.navigator;
  }
});
