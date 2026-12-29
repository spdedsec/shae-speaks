import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import type { CreateRoomResponse } from "../../../packages/shared/src/protocol.js";
import { createRelayServer } from "../../server/src/app.js";
import {
  checkCompatibility,
  formatCallTimer,
  parseManualJoin,
  parseRoomFromUrl,
  resolveRemoteStream,
} from "../src/helpers.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, "../../..");
const webDistDir = path.join(repoRoot, "apps/web/dist");

describe("web helpers", () => {
  test("parseRoomFromUrl parses #t=, #key=, #token=, and ?t= invite URLs", () => {
    assert.deepEqual(parseRoomFromUrl("https://shae.example/r/room_123-abc#t=secretTok_1"), {
      roomId: "room_123-abc",
      token: "secretTok_1",
    });

    assert.deepEqual(parseRoomFromUrl("/r/abcd1234#key=1234"), {
      roomId: "abcd1234",
      token: "1234",
    });

    assert.deepEqual(parseRoomFromUrl("/r/myRoom99/?token=hello%20world"), {
      roomId: "myRoom99",
      token: "hello world",
    });

    assert.equal(parseRoomFromUrl("/"), null);
    assert.equal(parseRoomFromUrl("/r/abcd1234"), null);
    assert.equal(parseRoomFromUrl("/r/abcd1234#t="), null);
    assert.equal(parseRoomFromUrl(""), null);
  });

  test("parseManualJoin handles full invite links or roomId + token pairs", () => {
    assert.deepEqual(parseManualJoin("https://host.test/r/roomA#t=tokA", ""), {
      roomId: "roomA",
      token: "tokA",
    });

    assert.deepEqual(parseManualJoin("roomB_1", "tokB_2"), {
      roomId: "roomB_1",
      token: "tokB_2",
    });

    assert.equal(parseManualJoin("roomB_1", ""), null);
    assert.equal(parseManualJoin("invalid room id", "tok"), null);
  });

  test("formatCallTimer formats seconds into MM:SS", () => {
    assert.equal(formatCallTimer(0), "00:00");
    assert.equal(formatCallTimer(9), "00:09");
    assert.equal(formatCallTimer(65), "01:05");
    assert.equal(formatCallTimer(600), "10:00");
    assert.equal(formatCallTimer(3661), "61:01");
    assert.equal(formatCallTimer(-5), "00:00");
    assert.equal(formatCallTimer(Number.NaN), "00:00");
  });

  test("checkCompatibility reports missing browser capabilities and insecure context", () => {
    const okReport = checkCompatibility({
      isSecureContext: true,
      hasRTCPeerConnection: true,
      hasMediaDevicesGetUserMedia: true,
      hasWebSocket: true,
      hasMediaStream: true,
    });
    assert.equal(okReport.supported, true);
    assert.deepEqual(okReport.issues, []);

    const badReport = checkCompatibility({
      isSecureContext: false,
      hasRTCPeerConnection: false,
      hasMediaDevicesGetUserMedia: false,
      hasWebSocket: false,
      hasMediaStream: false,
    });
    assert.equal(badReport.supported, false);
    assert.equal(badReport.issues.length, 5);
  });

  test("resolveRemoteStream uses event.streams[0] when present and falls back to new MediaStream([track])", () => {
    const OriginalMediaStream = globalThis.MediaStream;

    class FakeMediaStream {
      readonly tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        this.tracks = tracks;
      }
    }

    (globalThis as unknown as { MediaStream: typeof MediaStream }).MediaStream =
      FakeMediaStream as unknown as typeof MediaStream;

    try {
      const track = { id: "audio-1", kind: "audio" } as MediaStreamTrack;
      const existingStream = new FakeMediaStream([track]) as unknown as MediaStream;

      assert.equal(
        resolveRemoteStream({ streams: [existingStream], track }),
        existingStream,
      );

      const fallbackFromEmpty = resolveRemoteStream({
        streams: [],
        track,
      }) as unknown as FakeMediaStream;
      assert.notEqual(fallbackFromEmpty, existingStream);
      assert.deepEqual(fallbackFromEmpty.tracks, [track]);

      const fallbackFromNull = resolveRemoteStream({
        streams: null,
        track,
      }) as unknown as FakeMediaStream;
      assert.deepEqual(fallbackFromNull.tracks, [track]);
    } finally {
      (globalThis as unknown as { MediaStream: typeof MediaStream }).MediaStream =
        OriginalMediaStream;
    }
  });
});

describe("Safari 12 build & server smoke checks", () => {
  test("build:web produces Safari 12 compatible bundle, CSS, and HTML", async () => {
    execFileSync("npm", ["run", "build:web"], {
      cwd: repoRoot,
      stdio: "pipe",
    });

    const [appJs, stylesCss, indexHtml] = await Promise.all([
      fsp.readFile(path.join(webDistDir, "app.js"), "utf8"),
      fsp.readFile(path.join(webDistDir, "styles.css"), "utf8"),
      fsp.readFile(path.join(webDistDir, "index.html"), "utf8"),
    ]);

    // Forbidden modern APIs in Safari 12 runtime bundle
    assert.equal(appJs.includes("randomUUID"), false);
    assert.equal(appJs.includes("replaceAll"), false);
    assert.equal(appJs.includes("Object.fromEntries"), false);
    assert.equal(appJs.includes("structuredClone"), false);

    // Required Safari 12 fixes in app.js
    assert.equal(appJs.includes("execCommand"), true);
    assert.equal(appJs.includes("MediaStream"), true);
    assert.equal(appJs.includes(".load()"), true);

    // Forbidden CSS features in Safari 12
    assert.equal(/(?:^|[\s;{])(?:row-|column-)?gap\s*:/i.test(stylesCss), false);
    assert.equal(/\bdvh\b/i.test(stylesCss), false);
    assert.equal(stylesCss.includes("-webkit-flex"), true);

    // Required HTML elements & Safari 12 attributes
    assert.equal(indexHtml.includes("SHAE SPEAKS"), true);
    assert.equal(indexHtml.includes("playsinline"), true);
    assert.equal(indexHtml.includes('id="remote-audio"'), true);
    assert.equal(indexHtml.includes('id="view-home"'), true);
    assert.equal(indexHtml.includes('id="view-invite"'), true);
    assert.equal(indexHtml.includes('id="view-call"'), true);
    assert.equal(indexHtml.includes('id="debug-log"'), true);
    assert.equal(indexHtml.includes('id="btn-unlock-audio"'), true);
    assert.equal(/https?:\/\//i.test(indexHtml), false);
  });

  test("relay server serves /, /r/abcd1234#key=1234, /app.js, /styles.css and creates parseable room links", async () => {
    execFileSync("npm", ["run", "build:web"], {
      cwd: repoRoot,
      stdio: "pipe",
    });

    const relay = await createRelayServer({
      host: "127.0.0.1",
      port: 0,
      webDistDir,
      heartbeatIntervalMs: 60_000,
      sweepIntervalMs: 60_000,
    });

    try {
      const baseUrl = `http://127.0.0.1:${relay.port}`;

      const homeRes = await fetch(`${baseUrl}/`);
      assert.equal(homeRes.status, 200);
      assert.match(homeRes.headers.get("content-type") ?? "", /^text\/html/);
      assert.match(homeRes.headers.get("content-security-policy") ?? "", /default-src 'self'/);
      const homeHtml = await homeRes.text();
      assert.equal(homeHtml.includes("SHAE SPEAKS"), true);

      const inviteUrl = `${baseUrl}/r/abcd1234#key=1234`;
      const inviteRes = await fetch(inviteUrl);
      assert.equal(inviteRes.status, 200);
      assert.match(inviteRes.headers.get("content-type") ?? "", /^text\/html/);
      const inviteHtml = await inviteRes.text();
      assert.equal(inviteHtml, homeHtml);
      assert.deepEqual(parseRoomFromUrl(inviteUrl), {
        roomId: "abcd1234",
        token: "1234",
      });

      const jsRes = await fetch(`${baseUrl}/app.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") ?? "", /^application\/javascript/);
      const jsBody = await jsRes.text();
      assert.equal(jsBody.includes("MediaStream"), true);

      const cssRes = await fetch(`${baseUrl}/styles.css`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get("content-type") ?? "", /^text\/css/);
      const cssBody = await cssRes.text();
      assert.equal(cssBody.includes("-webkit-flex"), true);

      const createRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as CreateRoomResponse;
      assert.deepEqual(parseRoomFromUrl(`${baseUrl}${created.joinPath}`), {
        roomId: created.roomId,
        token: created.token,
      });
    } finally {
      await relay.close();
    }
  });
});
