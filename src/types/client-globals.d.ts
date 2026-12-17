/**
 * Ambient shapes of the Host's client module loader. The client half is not an
 * ES module: the Host hands it a `require` scoped to its own module table.
 */
interface DshClientModuleLoader {
	load(entry: { id: string; factory: (require: (id: string) => any) => unknown }): void;
}

interface Window {
	__ModuleLoader__: DshClientModuleLoader;
	// Names the Host and this plugin's own bundle hang off the page global.
	__DSH_BOOT__?: any;
	__mfxFetchPatched?: boolean;
	__mfxListAbortPatched?: boolean;
	__mfxListSyncState?: any;
	__mfxNetDebug?: any;
	__mfxListSyncDebug?: any;
	__mfxListThrottleDebug?: any;
	__mfxConnDebug?: any;
	__mfxAgentsDebug?: any;
}