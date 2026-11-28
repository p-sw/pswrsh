// 외부 Origin의 WebSocket은 거절된다. 게이트웨이 직접과 앱의 /ws 프록시 양쪽.
// 게이트웨이는 로그인한 계정만 받는다. 그래서 모든 시도에 로그인 쿠키를 실어,
// 거절이 Origin 때문인지(로그인이 없어서가 아니라) 본다.
import { type BrowserContext, expect, test } from "./support/fixtures";
import { WebSocket } from "ws";
import { parsePublicOrigin } from "../../src/server/origins";
import { APP_PORT, GATEWAY_PORT } from "./support/ports";

// global-setup starts the app with this process's environment, so it reads the same value.
const PUBLIC_ORIGIN = parsePublicOrigin(process.env.PSWRSH_PUBLIC_ORIGIN);

/** Addresses that look like the public origin but are not it. */
function publicLookalikes(origin: string) {
  const url = new URL(origin);
  const other = url.protocol === "https:" ? "http:" : "https:";
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  const parent = url.hostname.split(".").slice(1).join(".");
  return [
    `${other}//${url.host}`,
    ...(url.port ? [] : [`${url.protocol}//${url.hostname}:${defaultPort}`]),
    `${origin}.evil.example`,
    `${url.protocol}//evil.${url.host}`,
    ...(parent.includes(".") ? [`${url.protocol}//${parent}`] : []),
  ];
}

const ENDPOINTS = [
  { label: "게이트웨이 직접", url: `ws://127.0.0.1:${GATEWAY_PORT}/ws` },
  { label: "앱 /ws 프록시", url: `ws://127.0.0.1:${APP_PORT}/ws` },
];

const EXTERNAL_ORIGINS = [
  "https://evil.example",
  `http://evil.example:${APP_PORT}`,
  `http://127.0.0.1.evil.example:${APP_PORT}`,
  "http://localhost.evil.example",
  "http://evil.example/127.0.0.1",
  "null",
  // 같은 머신의 다른 웹앱도 외부다.
  "http://127.0.0.1:9999",
  "http://localhost:9999",
  "http://[::1]:9999",
  `http://[::1]:${APP_PORT}`,
  `https://127.0.0.1:${APP_PORT}`,
  `https://localhost:${APP_PORT}`,
  `http://127.0.0.1:${GATEWAY_PORT}`,
  // 앱 포트가 아닌 3000도 거절이어야 한다(테스트가 다른 포트로 돌 때만 의미가 있다).
  ...(APP_PORT === 3000 ? [] : ["http://127.0.0.1:3000", "http://localhost:3000"]),
  // 공개 주소(PSWRSH_PUBLIC_ORIGIN)와 비슷한 주소.
  ...(PUBLIC_ORIGIN ? publicLookalikes(PUBLIC_ORIGIN) : []),
];

/** The logged-in context's cookies, as a browser on the app's page would send them. */
async function cookieHeader(context: BrowserContext) {
  return (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
}

/** Sends the headers a browser on that page would send. */
function attempt(url: string, origin: string | undefined, cookie: string) {
  return new Promise<{ opened: boolean; status?: number }>((resolve) => {
    const socket = new WebSocket(url, {
      ...(origin === undefined ? {} : { origin }),
      headers: { cookie },
      handshakeTimeout: 10_000,
    });
    socket.once("open", () => {
      socket.terminate();
      resolve({ opened: true });
    });
    socket.once("unexpected-response", (_request, response) => {
      socket.terminate();
      resolve({ opened: false, status: response.statusCode });
    });
    socket.once("error", () => resolve({ opened: false }));
  });
}

for (const { label, url } of ENDPOINTS) {
  test.describe(label, () => {
    for (const origin of EXTERNAL_ORIGINS) {
      test(`Origin ${origin} 은 열리지 않는다`, async ({ context }) => {
        expect((await attempt(url, origin, await cookieHeader(context))).opened).toBe(false);
      });
    }

    test("Origin 헤더가 없으면 열리지 않는다", async ({ context }) => {
      expect((await attempt(url, undefined, await cookieHeader(context))).opened).toBe(false);
    });

    // 공개 주소는 PSWRSH_PUBLIC_ORIGIN이고, 없으면 기본값 https://ssh.psw.kr(Cloudflare Tunnel)이다.
    const appOrigins = [`http://127.0.0.1:${APP_PORT}`, `http://localhost:${APP_PORT}`, ...(PUBLIC_ORIGIN ? [PUBLIC_ORIGIN] : [])];
    for (const origin of appOrigins) {
      test(`앱 Origin ${origin} 은 열린다`, async ({ context }) => {
        expect((await attempt(url, origin, await cookieHeader(context))).opened).toBe(true);
      });
    }

    test("앱 Origin이어도 로그인 쿠키가 없으면 열리지 않는다", async () => {
      expect((await attempt(url, `http://127.0.0.1:${APP_PORT}`, "")).opened).toBe(false);
    });
  });
}
