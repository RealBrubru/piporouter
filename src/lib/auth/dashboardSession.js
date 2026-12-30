import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings } from "@/lib/localDb";

import { getInitialPassword, usesDefaultPassword } from "./initialPassword.js";
const SESSION_MAX_AGE_SEC = 24 * 60 * 60;

let secret;

function sessionSecret(create = false) {
  if (secret) return secret;
  const file = path.join(DATA_DIR, "jwt-secret");
  let value = process.env.JWT_SECRET;
  try {
    value ||= fs.readFileSync(file, "utf8").trim();
  } catch {}
  if (!value && create) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    value = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(file, value, { mode: 0o600 });
  }
  if (value) secret = new TextEncoder().encode(value);
  return secret;
}

export function budgetSimulationVerificationKey() {
  const key = sessionSecret();
  return key && crypto.createHmac("sha256", key).update("piporouter:budget-simulation-binding:v1").digest();
}

export function shouldUseSecureCookie(request) {
  const forceSecureCookie = process.env.AUTH_COOKIE_SECURE === "true";
  const forwardedProto = request?.headers?.get?.("x-forwarded-proto");
  const isHttpsRequest = forwardedProto === "https";
  return forceSecureCookie || isHttpsRequest;
}

export async function createDashboardAuthToken(claims = {}) {
  return new SignJWT({ authenticated: true, ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("24h")
    .sign(sessionSecret(true));
}

export async function verifyDashboardAuthToken(token) {
  return (await getDashboardAuthSession(token)) !== null;
}

export async function getDashboardAuthSession(token) {
  if (!token) return null;
  try {
    const key = sessionSecret();
    if (!key) return null;
    const { payload } = await jwtVerify(token, key);
    return payload;
  } catch {
    return null;
  }
}

export function dashboardAuthCookieName() {
  return process.env.PIPOROUTER_PROTECTED_READ_DIR ? "protected_ops_auth_token" : "auth_token";
}

export async function setDashboardAuthCookie(cookieStore, request, claims = {}) {
  const token = await createDashboardAuthToken(claims);
  cookieStore.set(dashboardAuthCookieName(), token, {
    httpOnly: true,
    secure: shouldUseSecureCookie(request),
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SEC,
  });
}

export function clearDashboardAuthCookie(cookieStore) {
  cookieStore.delete(dashboardAuthCookieName());
}

// Verify the current dashboard password (re-auth for sensitive actions).
export async function verifyDashboardPassword(password, { requireConfigured = false } = {}) {
  if (typeof password !== "string" || !password) return false;
  const settings = await getSettings();
  if (requireConfigured && usesDefaultPassword(settings ?? {})) return false;
  const storedHash = settings?.password;
  if (storedHash) return bcrypt.compare(password, storedHash);
  return password === getInitialPassword();
}
