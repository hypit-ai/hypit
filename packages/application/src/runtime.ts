export type ApplicationHardwareProfile = {
  readonly platform: string;
  readonly videoEncoder: string;
  readonly hardwareEncoder: boolean;
  readonly gpuRenderer?: string;
  readonly hardwareGpu?: boolean;
  readonly gpuMemoryBudgetMiB?: number;
  readonly host?: {
    readonly platform: string;
    readonly arch: string;
    readonly availableCores: number;
    readonly totalMemoryBytes: number;
    readonly videoEncoder: string;
    readonly hardwareEncoder: boolean;
  };
  readonly client?: {
    readonly clientId: string;
    readonly locality: "loopback" | "remote";
    readonly platform?: string;
    readonly arch?: string;
    readonly gpuVendor?: string;
    readonly gpuRenderer?: string;
    readonly hardwareGpu?: boolean;
    readonly hardwareConcurrency?: number;
    readonly deviceMemoryGiB?: number;
    readonly gpuMemoryBudgetMiB?: number;
    readonly supportedVideoEncoders?: readonly string[];
  };
};

/**
 * Host-scoped audiovisual hardware & cache runtime owned by ApplicationHost.
 * Governs hardware probing, project-scoped derived media/render caches, and shared worker lifecycle.
 */
export interface ApplicationMediaRuntime {
  hardwareProfile(): Promise<ApplicationHardwareProfile>;
  clearProjectCache(projectId: string): Promise<void>;
  close(): Promise<void>;
}
