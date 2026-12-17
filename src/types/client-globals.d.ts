/**
 * Ambient shapes of the Host's client module loader. The client half is not an
 * ES module: the Host hands it a `require` scoped to its own module table.
 */
interface DshClientModuleLoader {
	load(entry: { id: string; factory: (require: (id: string) => any) => unknown }): void;
}

interface Window {
	__ModuleLoader__: DshClientModuleLoader;
	// Names the Host hangs off the page global.
	__DSH_BOOT__?: any;
}
