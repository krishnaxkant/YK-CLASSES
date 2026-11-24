// Update the role route without reloading the shared portal document.
export function navigatePortal(path) {
  if (window.location.pathname !== path) {
    window.history.replaceState(null, "", path);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
}
