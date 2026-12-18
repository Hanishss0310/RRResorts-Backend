/**
 * Centralized JWT Secret Configuration & Startup Validation
 * - Production requires an explicit, non-empty JWT_SECRET from environment variables.
 * - Non-production allows a local development fallback for convenience.
 */

const DEV_ONLY_FALLBACK_SECRET = "rr_coorg_holidays_local_dev_secret_key";

function isProductionEnv() {
  return String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";
}

function getJwtSecret() {
  const envSecret = process.env.JWT_SECRET ? String(process.env.JWT_SECRET).trim() : "";
  if (envSecret) {
    return envSecret;
  }

  if (isProductionEnv()) {
    throw new Error(
      "FATAL: JWT_SECRET environment variable is missing or empty in production mode."
    );
  }

  return DEV_ONLY_FALLBACK_SECRET;
}

function validateJwtConfig() {
  const secret = getJwtSecret();
  if (isProductionEnv() && secret.length < 16) {
    throw new Error(
      "FATAL: JWT_SECRET in production must be at least 16 characters long."
    );
  }
  return secret;
}

module.exports = {
  getJwtSecret,
  validateJwtConfig
};
