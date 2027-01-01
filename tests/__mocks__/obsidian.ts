export async function requestUrl(): Promise<never> {
  throw new Error("requestUrl mock should not be called in unit tests");
}

export class TFile {}
export class TAbstractFile {}
export class Modal {}
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class Notice {}
