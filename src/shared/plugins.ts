export interface PluginOAuthProvider {
  id: string;
  label: string;
}

export type PluginSettingValue = string | number | boolean;
/** Array and object values travel as YAML text. */
export type PluginSettingType = 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'array' | 'object';

export interface PluginSetting {
  name: string;
  type: PluginSettingType;
  description: string;
  defaultValue: PluginSettingValue | null;
  options: string[];
  value: PluginSettingValue | null;
}

export interface InstalledPlugin {
  id: string;
  name: string;
  version: string | null;
  enabled: boolean;
  loaded: boolean;
  configError: string | null;
  oauthProviders: PluginOAuthProvider[];
  settings: PluginSetting[];
}

export interface PluginList {
  supported: boolean;
  plugins: InstalledPlugin[];
}

export interface PluginSettingsResult {
  list: PluginList;
  /** False when the save's reload went unseen (a poll failed, it timed out, or the proxy reports no generation), so `configError` may predate the save. */
  confirmed: boolean;
}

export interface StorePlugin {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  repository: string;
  tags: string[];
  installed: boolean;
  updateAvailable: boolean;
}
