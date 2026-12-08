/*
 * An offscreen document that reads pages of the audit log for the background
 * service worker. A service worker cannot parse HTML, and this page can. It
 * is created by poller.js for the length of one check.
 */
"use strict";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "pr-origin-audit-page" || sender.id !== chrome.runtime.id) {
    return false;
  }
  fetchPage(message.org, message.query, message.after).then(
    page => sendResponse({ page }),
    error => {
      sendResponse({
        error: {
          kind: error instanceof AuditLogError ? error.kind : "other",
          message: error instanceof AuditLogError ? error.message : String(error),
        },
      });
      if (!(error instanceof AuditLogError)) {
        throw error;
      }
    });
  return true;
});
