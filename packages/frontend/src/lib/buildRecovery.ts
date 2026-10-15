import { currentBundleId, fetchDeployedBundleId } from './version';

const RELOAD_TARGET_KEY = 'orbi:module-reload-target';

export function isModuleLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk .+ failed/i.test(message);
}

export function reloadCurrentBuild(): void {
  const url = new URL(window.location.href);
  url.searchParams.set('_orbi_reload', String(Date.now()));
  window.location.replace(url.toString());
}

interface RecoveryOptions {
  currentBundle: () => string | null;
  deployedBundle: () => Promise<string | null>;
  lastReloadTarget: () => string | null;
  saveReloadTarget: (target: string) => void;
  reload: () => void;
  online: () => boolean;
}

export function createBuildRecovery(options: RecoveryOptions) {
  let pending: Promise<boolean> | null = null;
  return (error: unknown): Promise<boolean> => {
    if (!isModuleLoadError(error) || !options.online()) return Promise.resolve(false);
    if (pending) return pending;
    pending = (async () => {
      const current = options.currentBundle();
      if (!current) return false;
      const deployed = await options.deployedBundle();
      // Only replace a stale build. Offline errors and failures in the current
      // build remain visible, and a persisted guard prevents reload loops.
      if (!deployed || current === deployed || options.lastReloadTarget() === deployed) return false;
      options.saveReloadTarget(deployed);
      options.reload();
      return true;
    })().catch(() => false).finally(() => { pending = null; });
    return pending;
  };
}

export const recoverStaleBuild = createBuildRecovery({
  currentBundle: currentBundleId,
  deployedBundle: fetchDeployedBundleId,
  lastReloadTarget: () => sessionStorage.getItem(RELOAD_TARGET_KEY),
  saveReloadTarget: (target) => sessionStorage.setItem(RELOAD_TARGET_KEY, target),
  reload: reloadCurrentBuild,
  online: () => navigator.onLine,
});
