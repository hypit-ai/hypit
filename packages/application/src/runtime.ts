export type ApplicationHardwareProfile = {
  readonly platform: string;
  readonly videoEncoder: string;
  readonly hardwareEncoder: boolean;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
};

/**
 * Host-scoped audiovisual hardware & cache runtime owned by ApplicationHost.
 * Governs hardware probing, project-scoped derived media/render caches, and shared worker lifecycle.
 */
export interface ApplicationMediaRuntime {
  hardwareProfile(): Promise<ApplicationHardwareProfile>;
  clearProjectCache(projectId: string): Promise<void>;
  setForegroundBusy?(
    leaseId: string,
    busy: boolean,
    cooldownMs?: number,
    options?: { readonly releaseAuxiliary?: boolean },
  ): void;
  releaseForegroundLease?(leaseId: string): void;
  setIdlePrerenderEnabled?(enabled: boolean): void;
  close(): Promise<void>;
}
