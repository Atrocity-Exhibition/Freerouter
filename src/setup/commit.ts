import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { writeConfig } from "../config/load";
import { type Config, configSchema } from "../config/schema";
import { applyStagedKeyChanges } from "../keys/store";
import { providerSchema } from "../registry/schema";
import {
  deleteUserProviderFiles,
  findUserProviderFiles,
  validateNewProviderId,
  writeUserProvider,
} from "../registry/user-providers";
import { openDatabase } from "../store/db";
import { upsertModels } from "../store/models";
import type { NormalizedModel } from "../sync/normalize";
import { errorMessage } from "../util/errors";
import type { SetupState } from "./state";

export interface CommitSetupOptions {
  userDir?: string;
  writeConfigFn?: (config: Config) => Promise<void>;
  upsertModelsFn?: (providerId: string, models: NormalizedModel[], syncedAt: string) => void;
}

export interface CommitSetupResult {
  warnings: string[];
  writtenProviders: string[];
  deletedProviderFiles: string[];
}

export async function commitSetupState(
  state: SetupState,
  options: CommitSetupOptions = {},
): Promise<CommitSetupResult> {
  const validatedConfig = configSchema.parse(state.config);
  for (const provider of state.stagedProviders.values()) {
    const idError = validateNewProviderId(provider.id);
    if (idError) {
      throw new Error(idError);
    }
    providerSchema.parse(provider);
  }

  const backupFiles = new Map<string, string>();
  const existingFilesByProvider = new Map<string, string[]>();
  const createdFiles: string[] = [];
  const warnings: string[] = [];
  const writtenProviders: string[] = [];
  const deletedProviderFiles: string[] = [];

  const targetIdsForBackup = new Set<string>([
    ...state.deletedProviders,
    ...state.stagedProviders.keys(),
  ]);

  for (const id of targetIdsForBackup) {
    const found = await findUserProviderFiles(id, options.userDir);
    warnings.push(...found.warnings);
    existingFilesByProvider.set(id, found.files);
    for (const filePath of found.files) {
      if (!backupFiles.has(filePath)) {
        backupFiles.set(filePath, await readFile(filePath, "utf8"));
      }
    }
  }

  const keyTxn = await applyStagedKeyChanges(state.stagedKeys);

  const restoreFiles = async (): Promise<void> => {
    for (const filePath of createdFiles) {
      await rm(filePath, { force: true });
    }
    for (const [filePath, contents] of backupFiles.entries()) {
      await writeFile(filePath, contents, { encoding: "utf8", mode: 0o600 });
      await chmod(filePath, 0o600);
    }
  };

  try {
    for (const id of state.deletedProviders) {
      const removed = await deleteUserProviderFiles(id, options.userDir);
      warnings.push(...removed.warnings);
      deletedProviderFiles.push(...removed.deleted);
    }

    for (const provider of state.stagedProviders.values()) {
      const destPath = await writeUserProvider(provider, options.userDir);
      if (!backupFiles.has(destPath)) {
        createdFiles.push(destPath);
      }
      for (const oldPath of existingFilesByProvider.get(provider.id) ?? []) {
        if (oldPath !== destPath) {
          await rm(oldPath, { force: true });
          if (!deletedProviderFiles.includes(oldPath)) {
            deletedProviderFiles.push(oldPath);
          }
        }
      }
      writtenProviders.push(provider.id);
    }

    const persistConfig = options.writeConfigFn ?? writeConfig;
    await persistConfig(validatedConfig);

    if (state.stagedModels.size > 0) {
      const syncedAt = new Date().toISOString();
      try {
        if (options.upsertModelsFn) {
          for (const [providerId, models] of state.stagedModels.entries()) {
            options.upsertModelsFn(providerId, models, syncedAt);
          }
        } else {
          const db = openDatabase();
          try {
            for (const [providerId, models] of state.stagedModels.entries()) {
              upsertModels(db, providerId, models, syncedAt);
            }
          } finally {
            db.close();
          }
        }
      } catch (error) {
        warnings.push(
          `Saved config and keys, but failed to cache synced models: ${errorMessage(error)}`,
        );
      }
    }

    return {
      warnings,
      writtenProviders,
      deletedProviderFiles,
    };
  } catch (error) {
    const rollbackErrors: string[] = [];
    try {
      await restoreFiles();
    } catch (restoreError) {
      rollbackErrors.push(`file rollback failed: ${errorMessage(restoreError)}`);
    }
    try {
      await keyTxn.rollback();
    } catch (keyError) {
      rollbackErrors.push(`key rollback failed: ${errorMessage(keyError)}`);
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`${errorMessage(error)} (${rollbackErrors.join("; ")})`);
    }
    throw error;
  }
}
