export interface IProviderRuntime {
    isReady(): boolean;
    login(token: string): Promise<void>;
    waitForReady(timeoutMs?: number): Promise<void>;
    preload(createMissingChannels?: boolean): Promise<void>;
    getClient(): any;
    destroy(): Promise<void>;
    createStorageProvider(configs: any, options: any): any;
    getProvider(configs: any, options: any): any;
    createIndexStore(deps: any): any;
}