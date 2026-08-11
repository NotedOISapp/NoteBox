const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
let failed = false;

function fail(message) {
  console.error(message);
  failed = true;
}

function read(relativePath) {
  const absolutePath = path.join(root, relativePath);
  if (!fs.existsSync(absolutePath)) {
    fail(`Missing production-readiness artifact: ${relativePath}`);
    return '';
  }
  return fs.readFileSync(absolutePath, 'utf8');
}

function requireText(relativePath, required) {
  const content = read(relativePath);
  for (const value of required) {
    if (!content.includes(value)) fail(`${relativePath} is missing required production value: ${value}`);
  }
  return content;
}

function deploymentContract(relativePath, dockerfilePath, startCommand) {
  const raw = read(relativePath);
  if (!raw) return;
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    fail(`${relativePath} is not valid JSON.`);
    return;
  }
  if (config.build?.dockerfilePath !== dockerfilePath) fail(`${relativePath} must build ${dockerfilePath}.`);
  if (startCommand && config.deploy?.startCommand !== startCommand) fail(`${relativePath} has an unexpected start command.`);
  if (config.deploy?.healthcheckPath !== '/health') fail(`${relativePath} must use /health.`);
  if (config.deploy?.numReplicas !== 1) fail(`${relativePath} must pin one v1 replica.`);
}

deploymentContract('services/api/railway.api.json', 'services/api/Dockerfile', 'node dist/index.js');
deploymentContract('services/api/railway.receipt-provider.json', 'services/api/Dockerfile.receipt-provider', 'node dist/receiptProvider.js');
deploymentContract('apps/site/railway.json', 'apps/site/Dockerfile');

for (const file of [
  'services/api/Dockerfile',
  'services/api/Dockerfile.receipt-provider',
  'services/api/deploy/clamd-notebox.conf',
  'services/api/deploy/receipt-provider-entrypoint.sh',
  'apps/site/index.html',
  'apps/site/privacy/index.html',
  'apps/site/terms/index.html',
  'apps/site/support/index.html',
  'docs/release/PRODUCTION_DEPLOYMENT.md',
]) read(file);

requireText('apps/mobile/.env.example', [
  'EXPO_PUBLIC_API_URL=',
  'EXPO_PUBLIC_IOS_SUBSCRIPTION_PRODUCT_ID=com.notebox.pro.monthly',
]);
requireText('services/api/.env.example', [
  'CORS_ORIGIN=https://notebox.duotap.app',
  'PERSPECTIVE_MAX_INPUT_TOKENS=12000',
  'PERSPECTIVE_MODEL=gpt-4o-mini',
]);

for (const file of [
  'apps/site/index.html',
  'apps/site/privacy/index.html',
  'apps/site/terms/index.html',
  'apps/site/support/index.html',
]) requireText(file, ['DuoTap LLC', 'support@duotap.app']);

const privacy = requireText('apps/site/privacy/index.html', [
  'Saving a Note does not call an AI provider',
  'does not promise zero provider retention',
  'Railway',
  'Amazon Web Services',
  'OpenAI',
  'Apple',
]);
if (/no pii is sent|zero[- ]data[- ]retention/i.test(privacy)) fail('Public privacy copy contains an unsupported provider privacy promise.');

const submission = requireText('docs/release/STORE_SUBMISSION_PREP.md', [
  'https://notebox.duotap.app/privacy',
  'https://notebox.duotap.app/terms',
  'https://notebox.duotap.app/support',
  'Price and introductory offer: finalize after TestFlight',
]);
for (const forbidden of [
  /No PII is sent/i,
  /credentials bypass/i,
  /reviewer@notebox\.app/i,
  /\$4\.99\s*\/\s*month/i,
  /14-day free trial/i,
  /100% compliance/i,
]) {
  if (forbidden.test(submission)) fail(`Store submission copy still contains an unverified claim: ${forbidden}`);
}

if (failed) process.exit(1);
console.log('Production readiness repository contracts passed.');
