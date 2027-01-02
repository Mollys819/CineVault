'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED = new Set([
  'config:get', 'config:update', 'provider:test', 'releaseNotes:get', 'whatsNew:state',
  'folder:add', 'folder:remove', 'folder:setScanMode', 'dialog:pickFolder', 'dialog:pickPlayer',
  'library:list', 'library:get', 'library:clear',
  'scan:start', 'scan:pause', 'scan:resume', 'scan:status',
  'scrape:start', 'scrape:pause', 'scrape:resume',
  'rematch:search', 'rematch:apply',
  'subtitle:search', 'subtitle:apply', 'subtitle:align', 'subtitle:searchAndApplyTop',
  'subtitle:manualShift', 'subtitle:restore', 'subtitle:vtt', 'subtitle:embeddedVtt',
  'subtitle:coverage', 'subtitle:disableWrongExternals', 'subtitle:convertT2S',
  'subtitle:extractEmbedded', 'subtitle:opaqueMask',
  'subtitle:remuxSafety', 'subtitle:remux', 'subtitle:remuxRestore', 'subtitle:aiTranslate',
  'align:startAll', 'align:pauseAll', 'align:resumeAll',
  'pipeline:start', 'pipeline:pause', 'pipeline:resume', 'pipeline:status',
  'ai:getState', 'ai:detectHardware', 'ai:setEnabled', 'ai:setMode', 'ai:setTier', 'ai:updateLocal', 'ai:updateCloud',
  'ai:modelDownloadStart', 'ai:modelDownloadPause', 'ai:modelDownloadCancel', 'ai:installRuntime', 'ai:useOllama', 'ai:pullOllama',
  'ai:testConnection', 'ai:semanticSearch', 'ai:translateMovie', 'ai:guessMovie', 'ai:subtitleCheck',
  'play:external', 'jobs:getStatus', 'smoke:externalPlays',
  'updater:getState', 'updater:check', 'updater:download', 'updater:cancel', 'updater:install',
  'shell:openExternal', 'shell:showItemInFolder', 'data:openFolder', 'app:info',
]);

contextBridge.exposeInMainWorld('cv', {
  platform: process.platform,
  invoke: async (channel, ...args) => {
    if (!ALLOWED.has(channel)) throw new Error(`不支持的操作：${channel}`);
    const res = await ipcRenderer.invoke(channel, ...args);
    if (!res || res.ok !== true) throw new Error((res && res.error) || '操作失败');
    return res.data;
  },
  onEvent: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => {
      try { callback(payload); } catch (err) { console.error('[CineVault] event handler error', err); }
    };
    ipcRenderer.on('cv:event', listener);
    return () => ipcRenderer.removeListener('cv:event', listener);
  },
});
