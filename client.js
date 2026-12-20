/**
 * DSH Agent Hub — Client plugin shell (M1).
 *
 * The panel, sidebar entry and all UI arrive in M2. This shell only registers
 * a valid client module so the package installs cleanly as a bundle.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-agent-hub',
  factory() {
    return {
      inject: [],
      apply() {},
    };
  },
});
