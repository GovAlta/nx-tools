import {
  adspProjectTags,
  deploymentGenerator,
  getAdspConfiguration,
} from '@abgov/nx-oc';
import {
  addDependenciesToPackageJson,
  formatFiles,
  generateFiles,
  getWorkspaceLayout,
  installPackagesTask,
  names,
  readProjectConfiguration,
  Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { Linter } from '@nx/eslint';
import * as path from 'path';
import { consultAgent } from '../../utils/agent';
import { ensureServiceClient } from '../../utils/keycloak-admin';
import { PLUGIN_VERSION } from '../../utils/plugin-version';
import {
  addEslintQualityRules,
  addJestCoverageConfig,
  addSemgrepTarget,
  fixExpressServiceE2eProject,
} from '../../utils/quality';
import initGenerator from '../init/init';
import { DEFAULT_EXPRESS_SERVICE_PORT as DEFAULT_PORT } from '../../utils/express-service-port';
import {
  applyProxyToExistingFrontend,
  resolvePairedFrontendApp,
} from '../../utils/paired-project';
import { Schema, NormalizedSchema } from './schema';

async function normalizeOptions(
  host: Tree,
  options: Schema,
): Promise<NormalizedSchema> {
  const projectName = names(options.name).fileName;
  const projectRoot = `${getWorkspaceLayout(host).appsDir}/${projectName}`;

  const adsp = await getAdspConfiguration(host, options);

  const pairedFrontend = resolvePairedFrontendApp(host, options.pairedProject);

  return {
    ...options,
    projectName,
    projectRoot,
    adsp,
    database: options.database ?? 'none',
    cors: options.cors ?? true,
    pairedProjectTag: pairedFrontend?.tag,
  };
}

function addFiles(host: Tree, options: NormalizedSchema) {
  const templateOptions = {
    ...options,
    ...options.adsp,
    pairedProject: options.pairedProject ?? null,
    tmpl: '',
  };
  generateFiles(
    host,
    path.join(__dirname, 'files'),
    options.projectRoot,
    templateOptions,
  );
  if (options.database === 'postgres' || options.database === 'mongo') {
    generateFiles(
      host,
      path.join(__dirname, `files-${options.database}`),
      options.projectRoot,
      templateOptions,
    );
  }
}

export default async function (host: Tree, options: Schema) {
  // Checked before normalizeOptions, which resolves ADSP auth and can trigger
  // an interactive login — a missing peer shouldn't surface only after that.
  const { applicationGenerator: initExpress } =
    await import('@nx/express').catch(() => {
      throw new Error(
        "The 'express-service' generator requires the '@nx/express' plugin. Install it and re-run:\n  npm i -D @nx/express",
      );
    });

  const normalizedOptions = await normalizeOptions(host, options);

  // @nx/express's own Schema type doesn't declare e2eTestRunner, even though
  // its implementation forwards it straight through to @nx/node's own
  // applicationGenerator (which does). Assigning to an inferred-type const
  // first, rather than passing the object literal directly, sidesteps
  // TypeScript's excess-property check on a type that's simply incomplete.
  const initExpressOptions = {
    ...options,
    skipFormat: true,
    skipPackageJson: false,
    linter: Linter.EsLint,
    unitTestRunner: 'jest' as const,
    e2eTestRunner: 'jest' as const,
    js: false,
    directory: normalizedOptions.projectRoot,
  };
  await initExpress(host, initExpressOptions);

  // @nx/node:e2e-project's own generated output has two bugs of its own —
  // see fixExpressServiceE2eProject's doc comment for how each was confirmed.
  fixExpressServiceE2eProject(
    host,
    `${normalizedOptions.projectRoot}-e2e`,
    DEFAULT_PORT,
  );

  addDependenciesToPackageJson(
    host,
    {
      // The generated routes pass the app's own zod schemas to the SDK's
      // createValidationHandler, so the app and the SDK must share one zod major:
      // 2.35.0 is the first SDK release on zod ^4 (2.34.x and earlier are on ^3).
      '@abgov/adsp-service-sdk': '^2.35.0',
      // ^9.2.0 is the first zod-to-openapi release supporting zod >= 4.0.6.
      '@asteasolutions/zod-to-openapi': '^9.2.0',
      compression: '^1.8.1',
      ...(normalizedOptions.cors ? { cors: '^2.8.5' } : {}),
      dotenv: '^16.4.7',
      envalid: '^8.0.0',
      helmet: '^8.0.0',
      passport: '^0.7.0',
      'passport-anonymous': '^1.0.1',
      // Same floor as @abgov/adsp-service-sdk's own zod range, so npm dedupes to one copy.
      zod: '^4.6.7',
      // ^0.45.2, not ^0.44.0: CVE-2026-39356 (GHSA-gpj5-g38j-94v9, high) — sql.identifier()/.as()
      // didn't escape embedded quote delimiters before 0.45.2, allowing SQL injection through
      // identifier/alias construction built from untrusted input. Fixed upstream in 0.45.2; every
      // 0.44.x release is affected (0.x caret ranges don't cross the minor).
      ...(normalizedOptions.database === 'postgres'
        ? { 'drizzle-orm': '^0.45.2', pg: '^8.11.0' }
        : {}),
      ...(normalizedOptions.database === 'mongo' ? { mongoose: '^8.0.0' } : {}),
    },
    {
      '@types/compression': '^1.7.5',
      ...(normalizedOptions.cors ? { '@types/cors': '^2.8.17' } : {}),
      '@types/passport': '^1.0.16',
      '@types/passport-anonymous': '^1.0.3',
      supertest: '^7.0.0',
      '@types/supertest': '^6.0.0',
      ...(normalizedOptions.database === 'postgres'
        ? { 'drizzle-kit': '^0.31.0', '@types/pg': '^8.11.0' }
        : {}),
      'eslint-plugin-security': '^3.0.0',
      'eslint-plugin-no-secrets': '^2.0.0',
      'eslint-plugin-jest': '^28.0.0',
    },
  );

  addFiles(host, normalizedOptions);

  // When the frontend already exists (standalone use: backend generated after frontend),
  // retroactively apply the nginx/dev-proxy wiring that the frontend generator would have
  // set up if it had been given --pairedProject. Safe to call when the frontend doesn't
  // exist yet (composite generator ordering) — applyProxyToExistingFrontend returns early.
  if (normalizedOptions.pairedProject) {
    applyProxyToExistingFrontend(
      host,
      normalizedOptions.pairedProject,
      normalizedOptions.projectName,
    );
  }

  addEslintQualityRules(host, normalizedOptions.projectRoot, [
    '**/*.spec.ts',
    '**/*.test.ts',
  ]);
  addJestCoverageConfig(host, normalizedOptions.projectRoot);
  // Equips coding agents with grounded ADSP docs + Node SDK reference lookup,
  // and shared VS Code settings — nx-adsp's own workspace-root setup, run as
  // one step here in case `nx-adsp:init` hasn't been run standalone yet.
  await initGenerator(host);

  const projectConfig = readProjectConfiguration(
    host,
    normalizedOptions.projectName,
  );
  const targets = { ...projectConfig.targets };

  if (normalizedOptions.database !== 'none') {
    targets['dev-db'] = {
      executor: 'nx:run-commands',
      options: {
        command: 'bash scripts/dev-db.sh',
        cwd: '{projectRoot}',
      },
    };

    if (targets['serve']) {
      targets['serve'] = {
        ...targets['serve'],
        dependsOn: [...(targets['serve'].dependsOn ?? []), 'dev-db'],
      };
    }

    if (normalizedOptions.database === 'postgres') {
      targets['db:generate'] = {
        executor: 'nx:run-commands',
        options: { command: 'npx drizzle-kit generate', cwd: '{projectRoot}' },
      };
      targets['db:migrate'] = {
        executor: 'nx:run-commands',
        options: { command: 'npx drizzle-kit migrate', cwd: '{projectRoot}' },
      };
      targets['db:migrate:deploy'] = {
        executor: 'nx:run-commands',
        options: { command: 'npx drizzle-kit migrate', cwd: '{projectRoot}' },
      };
      targets['db:studio'] = {
        executor: 'nx:run-commands',
        options: { command: 'npx drizzle-kit studio', cwd: '{projectRoot}' },
      };

      // Ship the SQL migrations (drizzle/) into the build output so the migrate.js
      // init container can apply them at deploy time. Drizzle is pure TypeScript
      // with no client codegen, so the build has no db:generate prerequisite.
      if (targets['build']?.options) {
        targets['build'] = {
          ...targets['build'],
          options: {
            ...targets['build'].options,
            assets: [
              ...(targets['build'].options.assets ?? []),
              {
                input: `${normalizedOptions.projectRoot}/drizzle`,
                glob: '**/*',
                output: 'drizzle',
              },
            ],
          },
        };
      }
    }
  }

  // Record the database as a project tag so the nx-oc sandbox generator can
  // wire DATABASE_URL + the migrate init container without a --database flag.
  const dbTag = `adsp:database:${normalizedOptions.database}`;
  const newTags = [
    ...(normalizedOptions.database !== 'none' ? [dbTag] : []),
    ...(normalizedOptions.pairedProjectTag ? [normalizedOptions.pairedProjectTag] : []),
    ...adspProjectTags(normalizedOptions.env, normalizedOptions.adsp.tenant),
  ].filter((tag) => !(projectConfig.tags ?? []).includes(tag));
  const tags = [...(projectConfig.tags ?? []), ...newTags];

  updateProjectConfiguration(host, normalizedOptions.projectName, {
    ...projectConfig,
    targets,
    tags,
  });

  addSemgrepTarget(host, normalizedOptions.projectName);
  await formatFiles(host);

  if (normalizedOptions.adsp) {
    const clientId = `urn:ads:${normalizedOptions.adsp.tenant}:${normalizedOptions.projectName}`;
    const accessToken =
      normalizedOptions.accessToken ?? normalizedOptions.adsp.accessToken;
    const clientSecret = await ensureServiceClient(
      normalizedOptions.adsp.accessServiceUrl,
      normalizedOptions.adsp.tenantRealm,
      clientId,
      accessToken,
    );
    if (clientSecret) {
      // .env.local, not .env: CLIENT_SECRET is a generated, local-only value —
      // the same tier `nx dev-db` already uses for DATABASE_URL/MONGODB_URI.
      // .env.local is gitignored by nx-adsp:init (called above), which this
      // generator always runs. .env itself is left alone: it holds non-secret,
      // developer-owned config too (KEYCLOAK_ROOT_URL, DIRECTORY_URL, etc.) and
      // shouldn't be blanket-gitignored.
      const envLocalPath = `${normalizedOptions.projectRoot}/.env.local`;
      const existing = host.exists(envLocalPath)
        ? host.read(envLocalPath).toString()
        : '';
      if (!existing.includes('CLIENT_SECRET=')) {
        host.write(
          envLocalPath,
          `${existing ? existing.trimEnd() + '\n' : ''}CLIENT_SECRET=${clientSecret}\n`,
        );
      }
    }
  }

  // Consult the nx-adsp-agent to augment the project with ADSP capabilities.
  // The agent has access to template tools and a workspace; it generates new
  // files and modifications to integration files (main.ts, environment.ts)
  // which are applied directly to the Nx Tree.
  // Falls back silently if agent-service is unreachable or no accessToken.
  if (normalizedOptions.adsp && !options.skipAgent) {
    // Both normalizeOptions paths resolve a tenant-realm token via @abgov/adsp-cli,
    // so it's already on normalizedOptions.accessToken (--tenant) or adsp.accessToken.
    const accessToken =
      normalizedOptions.accessToken ?? normalizedOptions.adsp.accessToken;

    const mainTs =
      host.read(`${normalizedOptions.projectRoot}/src/main.ts`)?.toString() ??
      '';
    const environmentTs =
      host
        .read(`${normalizedOptions.projectRoot}/src/environment.ts`)
        ?.toString() ?? '';
    const eventsTs =
      host.read(`${normalizedOptions.projectRoot}/src/events.ts`)?.toString() ??
      '';
    const databaseTs =
      normalizedOptions.database !== 'none'
        ? (host
            .read(`${normalizedOptions.projectRoot}/src/database.ts`)
            ?.toString() ?? '')
        : undefined;

    const agentResult = await consultAgent(
      normalizedOptions.adsp.directoryServiceUrl,
      accessToken,
      {
        projectName: normalizedOptions.projectName,
        projectType: 'express-service',
        tenant: normalizedOptions.adsp.tenant,
        pluginVersion: PLUGIN_VERSION,
        existingFiles: {
          'src/main.ts': mainTs,
          'src/environment.ts': environmentTs,
          'src/events.ts': eventsTs,
          ...(databaseTs ? { 'src/database.ts': databaseTs } : {}),
        },
      },
      host,
      normalizedOptions.projectRoot,
    );

    // When the agent interaction ended without generating files — whether the
    // user was in a conversation or Ctrl+C'd before the agent responded —
    // confirm whether to proceed. Default to false when Ctrl+C was used.
    if (agentResult && agentResult.filesWritten === 0) {
      const { prompt } = await import('enquirer');
      const { proceed } = await prompt<{ proceed: boolean }>({
        type: 'confirm',
        name: 'proceed',
        message:
          'Agent interaction ended without generating files. Continue with base scaffolding?',
        initial: !agentResult.interrupted,
      });
      if (!proceed) {
        throw new Error('Generation aborted.');
      }
    }
  }

  await deploymentGenerator(host, {
    ...normalizedOptions,
    appType: 'node',
    project: normalizedOptions.projectName,
    database: normalizedOptions.database,
  });

  return () => {
    installPackagesTask(host);
  };
}
