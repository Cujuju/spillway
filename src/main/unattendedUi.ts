import type { UiHandlers } from './rpcHandlers';

type Provided = 'updateStatus' | 'checkForUpdates' | 'downloadUpdate' | 'installUpdate' | 'acceptInvite' | 'webAccess' | 'webInvite' | 'rotateWebToken' | 'removeWebLink';

/** UI handlers for web API callers: nobody is at this machine to answer a dialog, and its links to others are its own. */
export function unattendedUi(where: string): Omit<UiHandlers, Provided> {
  const unavailable = (feature: string) => () => { throw new Error(`${feature} is not available ${where}`); };
  return {
    pickProxyExecutable: unavailable('File picker'),
    mobileAllowLanFirewall: unavailable('Allowing Spillway in Windows Firewall'),
    openExternal: async () => undefined,
    openPath: unavailable('Opening local paths'),
    copyText: async () => undefined,
    setLimitTrays: async () => undefined,
    setAppTooltip: async () => undefined,
    taskbarDark: () => true,
    noticePreview: async () => undefined,
    evalImport: unavailable('File picker'),
    evalExportSave: unavailable('Save dialog'),
    archiveExportSave: unavailable('Save dialog'),
    diagnosticPrepare: unavailable('Diagnostic export'),
    diagnosticSave: unavailable('Diagnostic export'),
    diagnosticDiscard: async () => undefined,
    moveActivityStorage: unavailable('Moving activity storage'),
    compactActivityStorage: unavailable('Compacting activity storage'),
    importCredentials: unavailable('File picker'),
    exportCredential: unavailable('Save dialog'),
    remoteInstances: () => ({ activeId: null, instances: [], nearby: [], nearbyError: null, pairing: null }),
    saveRemoteInstance: unavailable('Linking remote instances'),
    removeRemoteInstance: unavailable('Linking remote instances'),
    testRemoteInstance: unavailable('Linking remote instances'),
    selectRemoteInstance: unavailable('Linking remote instances'),
    linkInstance: unavailable('Linking remote instances'),
    introduceInstances: unavailable('Linking remote instances'),
    askNearby: unavailable('Linking remote instances'),
    linkNearby: unavailable('Linking remote instances'),
    cancelNearby: unavailable('Linking remote instances'),
    dismissPairing: unavailable('Linking remote instances'),
    searchNearby: unavailable('Finding other Spillways'),
    webFirewall: unavailable('Checking Windows Firewall'),
    allowWebFirewall: unavailable('Allowing Spillway in Windows Firewall'),
  };
}
