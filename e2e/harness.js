(() => {
  const lang = new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'zh';
  const registrations = [];
  const cleanups = [];
  let dictionary = {};
  const translate = (key, values = {}) => {
    if (key === 'lang') return lang;
    const words = dictionary[lang] ?? dictionary.en ?? {};
    return String(words[key] ?? dictionary.en?.[key] ?? key).replace(/\{([\w]+)\}/g, (_, name) => String(values[name] ?? `{${name}}`));
  };
  const services = {
    layout: { selectPanel() {}, panelInfo: { value: { activePanelId: 'bots' }, subscribe() { return () => {}; } } },
    uiWorkspace: { openSession() {}, pickDirectory() { return null; } },
  };
  const slots = {
    inject(_name, register) { return register(); },
    register(options, component) {
      registrations.push({ options, component });
      return () => {};
    },
  };
  const ctx = {
    get(name) { return services[name]; },
    effect(effect) { const cleanup = effect(); if (typeof cleanup === 'function') cleanups.push(cleanup); return cleanup; },
    inject(_names, callback) {
      return callback({ ...services, slots, effect: (effect) => effect(), commandUi: { decorate: () => () => {} }, remote: null, remoteAccess: null });
    },
    slots,
    locale: {
      register(_namespace, words) { dictionary = words; return () => {}; },
      bind() { return translate; },
    },
  };
  const requireModule = (name) => {
    if (name === 'react') return React;
    if (name === 'react-dom') return ReactDOM;
    throw new Error(`Unexpected module: ${name}`);
  };
  const plugin = window.__dshQAFactory(requireModule);
  plugin.apply(ctx);
  const main = registrations.find((entry) => entry.options.name === 'main' && entry.options.key === 'bots');
  if (!main) throw new Error('DSH-QA Team main panel was not registered');
  const root = ReactDOM.createRoot(document.querySelector('#root'));
  root.render(React.createElement(main.component, { t: translate }));
  window.__dshQAReady = true;
  window.__dshQAHarness = { lang, registrations };
  window.addEventListener('pagehide', () => {
    root.unmount();
    for (const cleanup of cleanups.splice(0)) cleanup();
  }, { once: true });
})();
