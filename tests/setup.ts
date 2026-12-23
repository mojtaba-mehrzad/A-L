// Runs before every test file: point everything at the disposable test database BEFORE any app module is imported.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/ai_land_test";
if (!/test/i.test(new URL(process.env.DATABASE_URL).pathname)) throw new Error("Tests must use a *test* database");
process.env.ADMIN_TOKEN = "test-admin-token";
process.env.ENABLE_TEST_ENDPOINTS = "true";
process.env.ALLOW_MOCK_PROVIDER = "false"; // mock is allowed in tests via NODE_ENV=test only
for (const k of ["OPENROUTER_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY", "NVIDIA_API_KEY", "COHERE_API_KEY"]) delete process.env[k];
