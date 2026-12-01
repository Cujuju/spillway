export interface PluginOAuthProvider {
  id: string;
  label: string;
}

export type PluginSettingValue = string | number | boolean;
export type PluginSettingType = 'string' | 'number' | 'integer' | 'boolean' | 'enum';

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
  oauthProviders: PluginOAuthProvider[];
  settings: PluginSetting[];
}

export interface PluginList {
  supported: boolean;
  plugins: InstalledPlugin[];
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
