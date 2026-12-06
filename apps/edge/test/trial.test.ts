import { env, applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { consumeTrialGrant } from "../src/auth/trial";
import { sha256Hex, newRefresh } from "../src/auth/jwt";
import app from "../src/index";

beforeAll(() => applyD1Migrations(env.DB, env.MIGRATIONS as D1Migration[]));

async function invite() {
  const token = newRefresh(), now = Date.now();
  const grant = { tokenHash: await sha256Hex(token), email: "Trial@Example.com", issuedAt: now, expiresAt: now + 60_000 };
  return { token, now, grant, config: JSON.stringify([grant]) };
}

it("试用凭证仅绑定管理员设置的邮箱，默认拒绝、过期拒绝、并发仅消费一次", async () => {
  const g = await invite();
  expect(await consumeTrialGrant(env.DB, undefined, g.token, g.now)).toBeNull();
  expect(await consumeTrialGrant(env.DB, "{}", g.token, g.now)).toBeNull();
  expect(await consumeTrialGrant(env.DB, g.config, newRefresh(), g.now)).toBeNull();
  expect(await consumeTrialGrant(env.DB, g.config, g.token, g.grant.expiresAt)).toBeNull();
  const results = await Promise.all([consumeTrialGrant(env.DB, g.config, g.token, g.now), consumeTrialGrant(env.DB, g.config, g.token, g.now)]);
  expect(results.filter(x => x === "trial@example.com")).toHaveLength(1);
  expect(results.filter(x => x === null)).toHaveLength(1);
});

it("拒绝未来签发、超长有效期和非法配置", async () => {
  const g = await invite();
  for (const change of [{ issuedAt: g.now + 1 }, { expiresAt: g.now + 31 * 60_000 }, { email: "invalid" }]) {
    expect(await consumeTrialGrant(env.DB, JSON.stringify([{ ...g.grant, ...change }]), g.token, g.now)).toBeNull();
  }
});

it("真实登录路由签发会话且重放失败，不能使用请求中的邮箱换身份", async () => {
  const g = await invite();
  const bindings = { ...env, TEST_EMAIL_LOGIN: undefined, TRIAL_LOGIN_GRANTS: g.config };
  const login = (body: unknown) => app.request("https://cattt.test/api/auth/login", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}, bindings);
  expect((await login({email:"attacker@example.com",deviceId:"trial"})).status).toBe(401);
  const body = { emailToken:g.token,email:"attacker@example.com",deviceId:"trial" };
  const response = await login(body);
  expect(response.status).toBe(200);
  const session = await response.json() as {userId:string;accessToken:string};
  expect(session.accessToken).toBeTruthy();
  expect(await env.DB.prepare("SELECT email FROM users WHERE id=?").bind(session.userId).first("email")).toBe("trial@example.com");
  expect((await login(body)).status).toBe(401);
});
