// Clicking the toolbar icon opens the side panel. All logic lives in panel.js.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
