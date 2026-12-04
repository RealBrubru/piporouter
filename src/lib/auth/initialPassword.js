const DEFAULT_PASSWORD = "123456";

export function getInitialPassword() {
  return process.env.INITIAL_PASSWORD || DEFAULT_PASSWORD;
}

export function usesDefaultPassword(settings) {
  return !settings.password && getInitialPassword() === DEFAULT_PASSWORD;
}
