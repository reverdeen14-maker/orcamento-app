// Camada de dados: lê e grava a planilha no OneDrive pela Microsoft Graph (Excel online).
// Sem clientId configurado (ou em "modo demonstração"), usa uma cópia da planilha em demo-data.json.
const Dados = (() => {
  const GRAPH = 'https://graph.microsoft.com/v1.0';
  const cfg = window.APP_CONFIG;
  const RANGES = ['Painel!N2', 'Painel!B5:N25', 'Compromissos!B4:M5', 'Compromissos!B9:I80', 'Compromissos!K9:P40',
    'Compromissos!R8:S13', 'Orçamento!B6:P34', 'Orçamento!B37:P187'];
  const TABELAS = ['tbFluxo', 'tbCartao', 'tbContas', 'tbAvulsos', 'tbAjustes', 'tbCategorias', 'tbCartoes', 'tbEnvelopes', 'tbTipos',
    'tbContasBanco', 'tbMovContas'];

  let cliente = null, conta = null, sessao = null, itemId = null, raw = null, modo = 'demo', leituraFalhou = false;
  const calcCache = {};

  // ---------- datas (número de série do Excel) ----------
  const BASE = Date.UTC(1899, 11, 30);
  const paraSerie = (d) => Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - BASE) / 864e5);
  const deSerie = (n) => { const d = new Date(BASE + n * 864e5); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };

  // ---------- login Microsoft ----------
  // Login interativo próprio (OAuth 2.0 + PKCE), sem passar pelo loginRedirect
  // do MSAL: no Safari do iPhone ele caía numa página preta "data:" e a
  // renovação silenciosa do MSAL (iframe oculto) trava com
  // monitor_window_timeout. Aqui o botão navega direto para a Microsoft com
  // location.assign e a renovação é um fetch com refresh token (sem iframe).
  // O MSAL continua só como reserva para sessões antigas já guardadas.
  const AUTH = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
  const ESCOPOS_LOGIN = ['openid', 'profile', 'offline_access'].concat(cfg.escopos || []).join(' ');
  const redirectUri = () => location.origin + location.pathname;
  let pkcePronto = null; // {verifier, challenge, state} pré-calculado p/ o clique navegar na hora

  const b64url = (buf) => btoa(String.fromCharCode.apply(null, new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const aleatorio = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)).buffer);

  async function prepararPkce() {
    const verifier = aleatorio(48);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    pkcePronto = { verifier, challenge: b64url(digest), state: aleatorio(24) };
    return pkcePronto;
  }

  let tokensMemoria = null; // cópia em memória: se o localStorage falhar (cheio), a sessão vive nesta abertura
  const tokensGuardados = () => {
    try { return JSON.parse(localStorage.getItem('msTokens') || 'null') || tokensMemoria; }
    catch (e) { return tokensMemoria; }
  };
  function guardarTokens(r, anterior) {
    let nome = anterior && anterior.nome, usuario = anterior && anterior.usuario;
    if (r.id_token) {
      try {
        const c = JSON.parse(atob(r.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        nome = c.name || nome; usuario = c.preferred_username || c.email || usuario;
      } catch (e) { /* sem nome, segue */ }
    }
    const tk = { access: r.access_token, refresh: r.refresh_token || (anterior && anterior.refresh),
      exp: Date.now() + (Number(r.expires_in || 3600) - 60) * 1000, nome, usuario };
    tokensMemoria = tk;
    const gravar = () => { localStorage.setItem('msTokens', JSON.stringify(tk));
      return (JSON.parse(localStorage.getItem('msTokens') || 'null') || {}).refresh === tk.refresh; };
    try { if (!gravar()) throw new Error('não gravou'); }
    catch (e) {
      // localStorage cheio (a cópia da última leitura ocupa muito): libera o
      // cache de leitura e tenta de novo — token vale mais que cache.
      try { Object.keys(localStorage).filter((k) => k.startsWith('ultimoRaw')).forEach((k) => localStorage.removeItem(k)); gravar(); }
      catch (e2) { /* fica só em memória nesta abertura */ }
    }
    try { localStorage.removeItem('msRefreshErro'); } catch (e) { /* ignora */ }
    return tk;
  }
  async function pedirToken(corpo, viaServidor) {
    // viaServidor: repassa pelo Worker de lembretes (rota /token). Refresh
    // token obtido por device code é de cliente público NÃO-SPA: a Microsoft
    // recusa o resgate cross-origin direto do navegador (AADSTS90023), mesmo
    // com plataforma SPA no registro — e refresh de SPA expira em 24h. Quem
    // resgata sem Origin, do servidor, recebe normalmente.
    const r = viaServidor && cfg.lembretes
      ? await fetch(cfg.lembretes.replace(/\/$/, '') + '/token', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) })
      : await fetch(AUTH + '/token', { method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(corpo).toString() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      const e = new Error(j.error_description || j.error || ('token ' + r.status));
      e.codigoMs = j.error || ''; e.statusMs = r.status;
      throw e;
    }
    return j;
  }
  // Device code e refresh: tenta direto; se a Microsoft recusar o resgate
  // cross-origin (AADSTS90023), repete pelo servidor de lembretes.
  async function pedirTokenComReserva(corpo) {
    try { return await pedirToken(corpo); }
    catch (e) {
      if (!/AADSTS90023|Cross-origin token redemption/i.test(String(e.message || e))) throw e;
      try { return await pedirToken(corpo, true); }
      catch (e2) {
        const erro = new Error('AADSTS90023: a Microsoft não deixa renovar direto do navegador e a rota /token do servidor de lembretes ainda não respondeu (' +
          String(e2.message || e2).slice(0, 120) + ')');
        erro.codigoMs = 'AADSTS90023'; erro.semRotaServidor = true;
        throw erro;
      }
    }
  }
  // Retorno do login próprio: troca o código por tokens. true se era o nosso retorno.
  async function tratarRetornoProprio() {
    const q = new URLSearchParams(location.search);
    const pendente = (() => { try { return JSON.parse(localStorage.getItem('msLoginPendente') || 'null'); } catch (e) { return null; } })();
    if (!q.get('code') || !pendente || q.get('state') !== pendente.state) return false;
    localStorage.removeItem('msLoginPendente');
    const tk = guardarTokens(await pedirToken({ client_id: cfg.clientId, grant_type: 'authorization_code',
      code: q.get('code'), redirect_uri: redirectUri(), code_verifier: pendente.verifier, scope: ESCOPOS_LOGIN }), null);
    history.replaceState(null, '', location.pathname);
    conta = { name: tk.nome, username: tk.usuario };
    return true;
  }

  async function iniciar() {
    // Retorno do login da Microsoft tem prioridade sobre a demonstração:
    // se a URL traz um código (ou erro) de autorização, o login precisa ser
    // processado antes de qualquer coisa, senão o código se perde e o app
    // fica preso na demonstração.
    const retornoLogin = /[?#&](code|error)=/.test(location.href);
    if (retornoLogin) localStorage.removeItem('modoDemo');
    let preferirDemo = !retornoLogin && localStorage.getItem('modoDemo') === '1';
    // Se a demonstração não existe nesta implantação (sem demo-data.json),
    // não travar nela: volta para a tela de login em vez de repetir o erro.
    if (preferirDemo) {
      try {
        const r = await fetch('demo-data.json', { method: 'HEAD', cache: 'no-cache' });
        if (!r.ok) { localStorage.removeItem('modoDemo'); preferirDemo = false; }
      } catch (e) { /* sem internet: mantém a demonstração, que pode estar em cache */ }
    }
    if (!cfg.clientId || preferirDemo) { modo = 'demo'; return { modo, conta: null }; }
    // Dentro do iframe oculto da renovação silenciosa, o app não pode rodar:
    // quem lê a resposta da Microsoft é a janela principal.
    if (window.self !== window.top) { modo = 'login'; return { modo, conta: null }; }
    prepararPkce().catch(() => {});
    // Pede ao iOS para não descartar o armazenamento do app (refresh token mora nele).
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) { /* ignora */ }
    let entrou = false;
    try { entrou = await tratarRetornoProprio(); localStorage.removeItem('msLoginErro'); }
    catch (e) { localStorage.setItem('msLoginErro', String(e.message || e).slice(0, 120)); }
    if (!entrou) {
      const tk = tokensGuardados();
      if (tk && (tk.access || tk.refresh)) conta = { name: tk.nome, username: tk.usuario };
    }
    if (!conta && window.msal) {
      // Reserva: sessão antiga guardada pelo MSAL (ex.: navegador do computador).
      cliente = new window.msal.PublicClientApplication({
        auth: { clientId: cfg.clientId, authority: 'https://login.microsoftonline.com/consumers',
          redirectUri: redirectUri(), navigateToLoginRequestUrl: false },
        cache: { cacheLocation: 'localStorage', storeAuthStateInCookie: true },
        system: { iframeHashTimeout: 10000, loadFrameTimeout: 10000 }
      });
      try {
        const r = await cliente.handleRedirectPromise();
        conta = (r && r.account) || cliente.getAllAccounts()[0] || null;
      } catch (e) { conta = cliente.getAllAccounts()[0] || null; }
    }
    modo = conta ? 'onedrive' : 'login';
    if (!conta) setTimeout(retomarCodigo, 600);
    return { modo, conta: conta ? (conta.name || conta.username) : null };
  }
  // Um login que não terminou deixa a marca "login em andamento" no MSAL;
  // apaga antes de entrar para não travar uma sessão antiga.
  function destravarLogin() {
    [sessionStorage, localStorage].forEach((s) => {
      try { Object.keys(s).filter((k) => /interaction[._-]?status/i.test(k)).forEach((k) => s.removeItem(k)); } catch (e) { /* sem acesso */ }
    });
  }
  const standalone = () => navigator.standalone === true ||
    (window.matchMedia && matchMedia('(display-mode: standalone)').matches);

  async function urlAutorizacao() {
    const pk = pkcePronto || await prepararPkce();
    localStorage.setItem('msLoginPendente', JSON.stringify({ verifier: pk.verifier, state: pk.state }));
    const q = new URLSearchParams({ client_id: cfg.clientId, response_type: 'code',
      redirect_uri: redirectUri(), response_mode: 'query', scope: ESCOPOS_LOGIN,
      state: pk.state, code_challenge: pk.challenge, code_challenge_method: 'S256',
      prompt: 'select_account' });
    if (conta && conta.username) q.set('login_hint', conta.username);
    return AUTH + '/authorize?' + q.toString();
  }

  // No app da tela de início (standalone iOS), navegar para a Microsoft cai
  // numa folha do Safari com página preta "data:" e o retorno não volta para
  // o app (armazenamento separado do Safari). Lá o login é por código de
  // dispositivo: o app mostra um código, a pessoa digita em
  // microsoft.com/link (no Safari mesmo) e o token chega aqui por
  // fetch, sem navegação nenhuma. Exige "Permitir fluxos de cliente público"
  // ligado no registro do app na Microsoft.
  function telaCodigo(html) {
    let el = document.getElementById('ms-codigo');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ms-codigo';
      el.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);' +
        'display:flex;align-items:center;justify-content:center;padding:20px';
      document.body.appendChild(el);
    }
    el.innerHTML = '<div style="background:#fff;color:#111;border-radius:16px;padding:22px;' +
      'max-width:340px;width:100%;text-align:center;font-family:-apple-system,sans-serif">' + html + '</div>';
    return el;
  }
  const fecharTelaCodigo = () => { const el = document.getElementById('ms-codigo'); if (el) el.remove(); };

  // O código vale expires_in segundos (900 = 15 min na Microsoft). Ele fica
  // guardado no aparelho: trocar de app, o iOS suspender o PWA ou até fechar
  // e reabrir não perde o código nem o polling — ao voltar, retoma de onde
  // estava. Erro passageiro de rede não encerra nada; só expiração de
  // verdade (expired_token) ou o fim do prazo mostram "expirou".
  let codigoAtivo = false;
  async function entrarComCodigo(dcGuardado) {
    if (codigoAtivo) return;
    codigoAtivo = true;
    try {
      let dc = dcGuardado || null;
      if (!dc) {
        telaCodigo('<p>Pedindo um código para a Microsoft…</p>');
        try {
          // O endpoint /devicecode da Microsoft não manda CORS (o /token manda),
          // então o pedido do código passa pelo servidor de lembretes, que só
          // repassa client_id+escopos e devolve a resposta com CORS.
          const r = await fetch(cfg.lembretes.replace(/\/$/, '') + '/devicecode', { method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_id: cfg.clientId, scope: ESCOPOS_LOGIN }) });
          dc = await r.json().catch(() => ({}));
          if (!r.ok || !dc.device_code) throw new Error(dc.error_description || dc.error || ('devicecode ' + r.status));
        } catch (e) {
          telaCodigo('<h3>Não deu para pedir o código</h3><p style="font-size:14px">' +
            String(e.message || e).slice(0, 220) + '</p>' +
            '<button id="ms-codigo-novo" style="padding:10px 18px;border-radius:10px;border:0;background:#0A4A38;color:#fff;margin-right:8px">Tentar de novo</button>' +
            '<button id="ms-codigo-fechar" style="padding:10px 18px;border-radius:10px;border:0;background:#eee">Fechar</button>');
          document.getElementById('ms-codigo-novo').onclick = () => { codigoAtivo = false; entrarComCodigo(); };
          document.getElementById('ms-codigo-fechar').onclick = fecharTelaCodigo;
          return;
        }
        dc.fim = Date.now() + Number(dc.expires_in || 900) * 1000;
        try { localStorage.setItem('msCodigoPendente', JSON.stringify(
          { device_code: dc.device_code, user_code: dc.user_code, fim: dc.fim, interval: dc.interval, verification_uri: dc.verification_uri })); } catch (e) { /* segue sem guardar */ }
      }
      const fim = dc.fim;
      const mmss = () => { const s = Math.max(0, Math.round((fim - Date.now()) / 1000));
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
      // Conta pessoal usa microsoft.com/link; devicelogin é p/ trabalho/escola
      // e recusa o código. Usar sempre o verification_uri que a Microsoft devolve.
      const uriCodigo = dc.verification_uri || 'https://www.microsoft.com/link';
      const uriTexto = uriCodigo.replace(/^https?:\/\/(www\.)?/, '');
      const desenhar = () => {
        telaCodigo('<h3>Entrar na conta Microsoft</h3>' +
          '<p style="font-size:14px">Toque em <b>Copiar código</b>, abra <b>' + uriTexto + '</b> ' +
          'no Safari, cole o código e entre na sua conta:</p>' +
          '<p style="font-size:32px;font-weight:700;letter-spacing:3px;margin:14px 0">' + dc.user_code + '</p>' +
          '<p style="font-size:13px;color:#555">O código vale por <b id="ms-codigo-tempo">' + mmss() + '</b>. ' +
          'Pode trocar de app sem pressa: ao voltar aqui, o app continua esperando e entra sozinho.</p>' +
          '<button id="ms-codigo-copiar" style="padding:12px 18px;border-radius:10px;border:0;background:#0A4A38;color:#fff;margin:4px">Copiar código</button>' +
          '<a href="' + uriCodigo + '" target="_blank" rel="noopener" ' +
          'style="display:inline-block;padding:12px 18px;border-radius:10px;background:#eee;color:#111;text-decoration:none;margin:4px">Abrir ' + uriTexto + '</a>' +
          '<br><button id="ms-codigo-fechar" style="padding:10px 18px;border-radius:10px;border:0;background:transparent;color:#555;margin-top:6px">Cancelar</button>');
        document.getElementById('ms-codigo-fechar').onclick = () => {
          dc.cancelado = true; localStorage.removeItem('msCodigoPendente'); fecharTelaCodigo(); };
        document.getElementById('ms-codigo-copiar').onclick = async (ev) => {
          const b = ev.currentTarget;
          try { await navigator.clipboard.writeText(dc.user_code); b.textContent = 'Copiado ✓'; }
          catch (e) {
            const ta = document.createElement('textarea');
            ta.value = dc.user_code; ta.style.cssText = 'position:fixed;opacity:0';
            document.body.appendChild(ta); ta.select();
            try { document.execCommand('copy'); b.textContent = 'Copiado ✓'; }
            catch (e2) { b.textContent = 'Segure o código para copiar'; }
            ta.remove();
          }
          setTimeout(() => { if (b.isConnected) b.textContent = 'Copiar código'; }, 2500);
        };
      };
      desenhar();
      // Contagem regressiva honesta + recoloca a tela se algo a removeu.
      const relogio = setInterval(() => {
        if (dc.cancelado) { clearInterval(relogio); return; }
        const t = document.getElementById('ms-codigo-tempo');
        if (!t) { if (Date.now() < fim) desenhar(); return; }
        t.textContent = mmss();
      }, 1000);
      let espera = Math.max(5, Number(dc.interval || 5)) * 1000;
      const dormir = (ms) => new Promise((ok) => {
        const t = setTimeout(ok, ms);
        const acordar = () => { if (!document.hidden) { clearTimeout(t); ok(); } };
        document.addEventListener('visibilitychange', acordar, { once: true });
        window.addEventListener('focus', acordar, { once: true });
        setTimeout(() => { document.removeEventListener('visibilitychange', acordar);
          window.removeEventListener('focus', acordar); }, ms + 1000);
      });
      while (!dc.cancelado && Date.now() < fim) {
        await dormir(espera);
        if (dc.cancelado) { clearInterval(relogio); return; }
        if (Date.now() >= fim) break;
        try {
          const tk = guardarTokens(await pedirTokenComReserva({ client_id: cfg.clientId,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: dc.device_code, scope: ESCOPOS_LOGIN }), null);
          conta = { name: tk.nome, username: tk.usuario };
          localStorage.removeItem('msLoginErro');
          localStorage.removeItem('msCodigoPendente');
          clearInterval(relogio);
          fecharTelaCodigo();
          location.reload();
          return;
        } catch (e) {
          const m = String(e.message || e);
          if (/slow_down/.test(m)) espera += 5000;
          else if (/expired_token/.test(m)) break; // expirou de verdade na Microsoft
          else if (/authorization_declined|access_denied/.test(m)) {
            clearInterval(relogio);
            localStorage.removeItem('msCodigoPendente');
            telaCodigo('<h3>Login cancelado lá na Microsoft</h3>' +
              '<p style="font-size:14px">Se foi sem querer, peça um código novo.</p>' +
              '<button id="ms-codigo-novo" style="padding:10px 18px;border-radius:10px;border:0;background:#0A4A38;color:#fff;margin-right:8px">Gerar novo código</button>' +
              '<button id="ms-codigo-fechar" style="padding:10px 18px;border-radius:10px;border:0;background:#eee">Fechar</button>');
            document.getElementById('ms-codigo-novo').onclick = () => { codigoAtivo = false; entrarComCodigo(); };
            document.getElementById('ms-codigo-fechar').onclick = fecharTelaCodigo;
            return;
          }
          // authorization_pending e qualquer erro passageiro (rede, "Load
          // failed" ao trocar de app etc.): continua esperando até o prazo.
        }
      }
      clearInterval(relogio);
      if (!dc.cancelado) {
        localStorage.removeItem('msCodigoPendente');
        telaCodigo('<h3>O código expirou</h3><p style="font-size:14px">Sem problema: gere outro, ele vale 15 minutos.</p>' +
          '<button id="ms-codigo-novo" style="padding:12px 18px;border-radius:10px;border:0;background:#0A4A38;color:#fff;margin-right:8px">Gerar novo código</button>' +
          '<button id="ms-codigo-fechar" style="padding:10px 18px;border-radius:10px;border:0;background:#eee">Fechar</button>');
        document.getElementById('ms-codigo-novo').onclick = () => { codigoAtivo = false; entrarComCodigo(); };
        document.getElementById('ms-codigo-fechar').onclick = fecharTelaCodigo;
      }
    } finally { codigoAtivo = false; }
  }
  // Ao abrir/voltar ao app com um código ainda válido guardado, retoma a
  // espera em vez de perder o login (o iOS suspende o PWA em segundo plano).
  function retomarCodigo() {
    if (!standalone() || codigoAtivo || tokensGuardados()) return;
    let dc = null;
    try { dc = JSON.parse(localStorage.getItem('msCodigoPendente') || 'null'); } catch (e) { /* ignora */ }
    if (!dc || !dc.device_code) return;
    if (Date.now() >= dc.fim) { localStorage.removeItem('msCodigoPendente'); return; }
    entrarComCodigo(dc);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) retomarCodigo(); });
  window.addEventListener('focus', retomarCodigo);

  async function entrar() {
    destravarLogin();
    localStorage.removeItem('loginAutoEm');
    try {
      if (standalone()) return entrarComCodigo();
      location.assign(await urlAutorizacao());
    } catch (e) { alert('Não consegui abrir o login da Microsoft: ' + (e.message || e) + '. Feche o app e abra de novo.'); }
  }
  const sair = () => {
    tokensMemoria = null;
    localStorage.removeItem('msTokens');
    if (cliente && conta && conta.homeAccountId) return cliente.logoutRedirect({ account: conta });
    conta = null; modo = 'login'; location.reload();
  };

  // Token válido: primeiro os tokens próprios (renova com refresh token, sem
  // iframe); sem eles, tenta a sessão antiga do MSAL. Se nada der, avisa
  // "entre de novo na conta" — nunca redireciona sozinho (era o que travava).
  // Renovação em voo único: ao abrir o app com o access token vencido, várias
  // leituras chamam token() ao mesmo tempo. Sem isto, cada uma renovava com o
  // MESMO refresh token; a Microsoft rotaciona/invalida o antigo e uma resposta
  // gravava por cima da outra — no dia seguinte o refresh guardado já tinha
  // sido consumido e o app pedia login de novo. Agora todos esperam a mesma
  // renovação. Falha passageira (rede, 5xx) tenta de novo e NÃO vira pedido de
  // login; só recusa de verdade (invalid_grant etc.) pede entrar de novo, com
  // o detalhe da Microsoft preservado para diagnóstico.
  let renovacaoEmCurso = null;
  const dormirMs = (ms) => new Promise((ok) => setTimeout(ok, ms));
  async function renovar(tk) {
    let ultimoErro = null;
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      if (tentativa) await dormirMs(tentativa === 1 ? 1200 : 3500);
      try {
        return guardarTokens(await pedirTokenComReserva({ client_id: cfg.clientId, grant_type: 'refresh_token',
          refresh_token: tk.refresh, scope: ESCOPOS_LOGIN }), tk).access;
      } catch (e) {
        ultimoErro = e;
        const codigo = e.codigoMs || '';
        if (e.semRotaServidor || /invalid_grant|interaction_required|consent_required|invalid_client|unauthorized_client/.test(codigo)) break;
        // rede/CORS/5xx/429: passageiro, tenta de novo com o mesmo refresh
      }
    }
    const detalhe = String((ultimoErro && ultimoErro.message) || ultimoErro).slice(0, 200);
    try { localStorage.setItem('msRefreshErro', new Date().toISOString() + ' ' + detalhe); } catch (e) { /* ignora */ }
    if (/invalid_grant|interaction_required|consent_required/.test((ultimoErro && ultimoErro.codigoMs) || ''))
      throw new Error('login_required (refresh recusado: ' + detalhe + ')');
    throw new Error('renovacao_falhou: não consegui renovar a sessão agora (' + detalhe + '). Toque em Tentar de novo.');
  }
  async function token(forcar) {
    const tk = tokensGuardados();
    if (!forcar && tk && tk.access && tk.exp > Date.now()) return tk.access;
    if (tk && tk.refresh) {
      if (!renovacaoEmCurso) renovacaoEmCurso = renovar(tk).finally(() => { renovacaoEmCurso = null; });
      return renovacaoEmCurso;
    }
    if (cliente && conta) {
      try {
        return (await cliente.acquireTokenSilent({ scopes: cfg.escopos, account: conta })).accessToken;
      } catch (e) {
        throw new Error('login_required (' + (e.errorCode || e.name || 'erro') + ')');
      }
    }
    const erroTroca = localStorage.getItem('msLoginErro');
    throw new Error('login_required (' + (erroTroca ? 'troca_codigo: ' + erroTroca : 'sem_sessao') + ')');
  }
  const ultimoErroRenovacao = () => { try { return localStorage.getItem('msRefreshErro'); } catch (e) { return null; } };

  // semSessao: para mexer numa planilha que não é a aberta (ligação entre os anos)
  async function api(metodo, caminho, corpo, tentativa = 0, semSessao = false, jaRenovou = false) {
    const h = { Authorization: 'Bearer ' + await token(jaRenovou) };
    if (corpo !== undefined) h['Content-Type'] = 'application/json';
    if (sessao && !semSessao) h['workbook-session-id'] = sessao;
    const r = await fetch(GRAPH + caminho, { method: metodo, headers: h, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
    if ((r.status === 429 || r.status === 503 || r.status === 504) && tentativa < 4) {
      await new Promise((ok) => setTimeout(ok, 1500 * (tentativa + 1)));
      return api(metodo, caminho, corpo, tentativa + 1, semSessao);
    }
    if (r.status === 401 && !jaRenovou) return api(metodo, caminho, corpo, tentativa, semSessao, true); // access recusado: renova e repete 1x
    if (!r.ok) {
      const txt = await r.text();
      if (sessao && !semSessao && /session/i.test(txt) && tentativa < 1) { sessao = null; await abrirSessao(); return api(metodo, caminho, corpo, tentativa + 1); }
      throw new Error('Erro ' + r.status + ' da Microsoft: ' + txt.slice(0, 300));
    }
    return r.status === 204 ? null : r.json();
  }

  // Ano aberto: o escolhido em Mais (vale até o fim do ano em que foi escolhido); senão, o ano de hoje.
  // Assim, em 1º de janeiro o app passa sozinho para a planilha do ano novo.
  const planilha = () => {
    const hojeAno = new Date().getFullYear();
    const escolhido = localStorage.getItem('ano'), em = Number(localStorage.getItem('anoEm'));
    const porAno = (a) => cfg.planilhas.find((p) => String(p.ano) === String(a));
    if (escolhido && em === hojeAno && porAno(escolhido)) return porAno(escolhido);
    return porAno(hojeAno) || cfg.planilhas[cfg.planilhas.length - 1];
  };
  const wb = () => '/me/drive/items/' + itemId + '/workbook';
  const folha = (s) => "/worksheets('" + encodeURIComponent(s) + "')";

  async function abrirSessao() {
    if (!itemId) {
      const p = planilha();
      itemId = (await api('GET', '/me/drive/root:/' + encodeURIComponent(p.caminho) + '?$select=id')).id;
    }
    sessao = (await api('POST', wb() + '/createSession', { persistChanges: true })).id;
  }
  // Solta a planilha no Excel Online logo depois de ler; sessão aberta deixa o Excel do PC em "somente leitura".
  async function fecharSessao() {
    if (!sessao) return;
    try { await api('POST', wb() + '/closeSession', {}); } catch (e) { /* já expirou */ }
    sessao = null;
  }

  async function lerRange(endereco) {
    const [s, a] = endereco.split('!');
    return (await api('GET', wb() + folha(s) + "/range(address='" + a + "')?$select=values")).values;
  }
  async function lerTabela(nome) {
    const r = await api('GET', wb() + "/tables('" + nome + "')/range?$select=values,address");
    return { address: r.address, values: r.values };
  }

  // várias leituras ao mesmo tempo, poucas por vez
  async function emLotes(itens, fn, n = 3) {
    const out = new Array(itens.length);
    let k = 0;
    await Promise.all(Array.from({ length: n }, async () => {
      while (k < itens.length) { const i = k++; out[i] = await fn(itens[i]); }
    }));
    return out;
  }

  // ---------- correção única da planilha (06/11/2026) ----------
  // Compromissos!O9 (coluna Recebido do "A receber") somava pela CATEGORIA: duas receitas com a mesma categoria
  // (Salário Bianca e Complemento Bianca) contavam o mesmo dinheiro. A fórmula nova confere pelo NOME quando há
  // mais de uma receita da mesma categoria. Só troca se encontrar exatamente a fórmula antiga; roda uma vez por ano/aparelho.
  const O9_NOVA = '=LET(n,INDEX(K9#,,2),c,INDEX(K9#,,3),'
    + 'nc,MMULT(--(c=TRANSPOSE(c)),SEQUENCE(ROWS(c),1,1,0)),'
    + 'pn,SUMIFS(tbFluxo[Valor],tbFluxo[Descrição],n,tbFluxo[Mês],MesRef)'
    + '+SUMIFS(tbFluxo[Valor],tbFluxo[Compromisso],n,tbFluxo[Descrição],"<>"&n,tbFluxo[Mês],MesRef),'
    + 'pc,SUMIFS(tbFluxo[Valor],tbFluxo[Categoria final],c,tbFluxo[Mês],MesRef,tbFluxo[Tipo],"Entrada"),'
    + 'IF((c="Diárias")+(c="Reembolso de terceiros")+(nc>1),pn,pc))';
  async function migrarRecebido() {
    const chave = 'migO9-' + planilha().ano;
    if (localStorage.getItem(chave)) return;
    const end = folha('Compromissos') + "/range(address='O9')";
    const f = String((await api('GET', wb() + end + '?$select=formulas')).formulas[0][0] || '');
    const antiga = /LET\(/i.test(f) && f.includes('tbFluxo[Categoria final]') && !/MMULT/i.test(f);
    if (antiga) {
      await api('PATCH', wb() + end, { formulas: [[O9_NOVA]] });
      // confere: se a fórmula nova não "espalhar" certo (erro ou sem valores), volta a antiga na hora
      const v = (await api('GET', wb() + folha('Compromissos') + "/range(address='O9:O12')?$select=values")).values.map((l) => l[0]);
      const ruim = v.some((x) => typeof x === 'string' && x.startsWith('#')) || typeof v[0] !== 'number';
      if (ruim) { await api('PATCH', wb() + end, { formulas: [[f]] }); localStorage.setItem(chave, 'falhou'); return; }
    }
    localStorage.setItem(chave, antiga ? 'corrigida' : 'ok');
  }

  // ---------- correção única da mesada do Miguel (09/11/2026) ----------
  // Antes: compra no cartão com categoria Mesada Miguel recalculava TODAS as sextas, até as já pagas.
  // Agora: sexta paga fica com o valor pago; o que sobra (limite − cartão − já pago) divide entre as não pagas.
  // Troca só os dois trechos exatos da fórmula de Compromissos!B9 (o resto fica igual) e a célula "Por sexta" (S13).
  let avisoMigracao = '';
  const pegarAvisoMigracao = () => { const a = avisoMigracao; avisoMigracao = ''; return a; };
  const MES_ANT1 = 'mp,ROUND(ms/mn,2),';
  const MES_NOV1 = 'mpg,SUMIFS(tbFluxo[Valor],tbFluxo[Descrição],"Mesada Miguel sexta "&mk,tbFluxo[Mês],m)'
    + '+SUMIFS(tbFluxo[Valor],tbFluxo[Compromisso],"Mesada Miguel sexta "&mk,tbFluxo[Descrição],"<>"&("Mesada Miguel sexta "&mk),tbFluxo[Mês],m),'
    + 'mpt,SUM(mpg),mnu,SUM(--(mpg=0)),mrs,MAX(0,ml-mc-mpt),mp,IF(mnu>0,ROUND(mrs/mnu,2),0),mlu,MAX(IF(mpg=0,mk,0)),';
  const MES_ANT2 = 'IF(mk=mn,ms-mp*(mn-1),mp)';
  const MES_NOV2 = 'IF(mpg>0,mpg,IF(mk=mlu,mrs-mp*(mnu-1),mp))';
  const MES_S13 = '=LET(m,MesRef,k,SEQUENCE(S12),n,"Mesada Miguel sexta "&k,'
    + 'pg,SUMIFS(tbFluxo[Valor],tbFluxo[Descrição],n,tbFluxo[Mês],m)+SUMIFS(tbFluxo[Valor],tbFluxo[Compromisso],n,tbFluxo[Descrição],"<>"&n,tbFluxo[Mês],m),'
    + 'nu,SUM(--(pg=0)),IFERROR(IF(nu>0,ROUND(MAX(0,S9-S10-SUM(pg))/nu,2),0),0))';
  async function migrarMesada() {
    const chave = 'migMesada-' + planilha().ano;
    if (localStorage.getItem(chave)) return;
    const comp = folha('Compromissos');
    const lerF = async (a) => String((await api('GET', wb() + comp + "/range(address='" + a + "')?$select=formulas")).formulas[0][0] || '');
    const f = await lerF('B9');
    const conta = (s, t) => s.split(t).length - 1;
    if (f.includes('mpg,')) { localStorage.setItem(chave, 'ok'); return; }
    if (conta(f, MES_ANT1) !== 1 || conta(f, MES_ANT2) !== 1) {
      localStorage.setItem(chave, 'nao-encontrada');
      avisoMigracao = 'Não consegui ajustar a regra da mesada na planilha (fórmula diferente do esperado). Avise o assistente.';
      return;
    }
    const s13 = await lerF('S13');
    await api('PATCH', wb() + comp + "/range(address='B9')", { formulas: [[f.replace(MES_ANT1, MES_NOV1).replace(MES_ANT2, MES_NOV2)]] });
    await api('PATCH', wb() + comp + "/range(address='S13')", { formulas: [[MES_S13]] });
    // confere: a lista do mês tem que continuar aparecendo (datas na coluna B, valores na G), sem erro
    const v = (await api('GET', wb() + comp + "/range(address='B9:G14')?$select=values")).values;
    const ruim = typeof v[0][0] !== 'number' || v.some((l) => l.some((x) => typeof x === 'string' && x.startsWith('#')));
    if (ruim) {
      await api('PATCH', wb() + comp + "/range(address='B9')", { formulas: [[f]] });
      await api('PATCH', wb() + comp + "/range(address='S13')", { formulas: [[s13]] });
      localStorage.setItem(chave, 'falhou');
      avisoMigracao = 'A regra nova da mesada deu erro na planilha e foi desfeita. Avise o assistente.';
      return;
    }
    localStorage.setItem(chave, 'corrigida');
    avisoMigracao = 'Mesada do Miguel ajustada: sextas já pagas não mudam mais.';
  }


  // ---------- conta da família: 99Pay -> Mercado Pago (22/12/2026) ----------
  // Lucas moveu o dinheiro da família para o Mercado Pago e zerou o 99Pay.
  // Quem "segue o Fluxo" é a coluna Ligação da tbContasBanco na planilha:
  // troca 'Fluxo principal' do 99Pay para o Mercado Pago. Idempotente:
  // confere os valores atuais antes de gravar e só marca como feito
  // depois de reler a tabela com a troca aplicada. Roda por planilha/ano.
  //
  // Correção da base (v50): a fórmula do "Saldo atual" da conta ligada
  // na planilha não é "último Saldo informado + Fluxo acumulado" (a
  // hipótese da v49). Pontos observados em 22/12/2026, Painel em
  // R$ 7.705,53: base manual de R$ 7.705,53 -> cartão R$ 10.702,17;
  // a v49 gravou base de R$ 4.708,89 (base − diferença) e o cartão
  // virou R$ −2.996,64, ou seja, com a data de hoje o componente do
  // Fluxo na fórmula vale −R$ 7.705,53 (cartão = base − 7.705,53).
  // Como a base entra somando, a base que faz o cartão bater com o
  // Painel é base atual + (Painel − cartão atual): nos números de
  // 22/12, 4.708,89 + (7.705,53 − (−2.996,64)) = R$ 15.411,06.
  // A correção grava esse novo "Saldo informado", sem tocar em
  // lançamento do Fluxo nem em receita/despesa. Só age onde houver
  // diferença (em 2027 o Mercado Pago já bate com o Painel e nada é
  // gravado), uma única vez por ano/aparelho, marcada só depois de
  // reler e conferir; o marcador na descrição impede duplicar o
  // ajuste se o recálculo demorar. O 99Pay, que ficou sem "Data do
  // saldo" (o saldo dele vinha só do Fluxo), recebe "Saldo informado"
  // R$ 0 para mostrar R$ 0,00 como conta comum em vez de "Informar
  // saldo".
  const MARCA_AJUSTE_BASE = 'Ajuste de base v2 — troca da conta da família';
  async function inserirMovConta(obj) {
    const t = await lerTabela('tbMovContas');
    const cab = t.values[0] || [];
    // colunas calculadas (fórmula na 1ª linha de dados) vão como null
    let calc = cab.map(() => false);
    const m = /^(?:'((?:[^']|'')+)'|([^!]+))!\$?([A-Z]+)\$?(\d+)/.exec(t.address || '');
    if (m && t.values.length > 1) {
      const folhaNome = (m[1] || m[2]).replace(/''/g, "'");
      const col0 = colNum(m[3]), lin = Number(m[4]) + 1;
      const end = colLetra(col0) + lin + ':' + colLetra(col0 + cab.length - 1) + lin;
      const r = await api('GET', wb() + folha(folhaNome) + "/range(address='" + end + "')?$select=formulas");
      calc = (r.formulas[0] || []).map((f) => typeof f === 'string' && f.startsWith('='));
    }
    const linha = cab.map((h, i) => (calc[i] ? null : (h in obj ? obj[h] : '')));
    await api('POST', wb() + "/tables('tbMovContas')/rows/add", { values: [linha] });
  }
  async function migrarContaFamilia() {
    const ano = planilha().ano;
    const chaveTroca = 'migContaFamiliaMP-' + ano;
    const chaveBase = 'migContaFamiliaBase-' + ano;
    if (localStorage.getItem(chaveTroca) && localStorage.getItem(chaveBase)) return;
    let t = await lerTabela('tbContasBanco');
    const cab = t.values[0] || [];
    const iConta = cab.indexOf('Conta'), iTipo = cab.indexOf('Tipo'), iLig = cab.indexOf('Ligação');
    const iSaldo = cab.indexOf('Saldo atual'), iDataSaldo = cab.indexOf('Data do saldo');
    if (iConta < 0 || iLig < 0) return;
    const achar = (vals) => {
      const linhas = vals.slice(1);
      return {
        i99: linhas.findIndex((l) => String(l[iConta]).trim() === '99Pay'),
        iMP: linhas.findIndex((l) => String(l[iConta]).trim() === 'Mercado Pago' && (iTipo < 0 || String(l[iTipo]).trim() === 'Conta'))
      };
    };
    let { i99, iMP } = achar(t.values);
    if (iMP < 0) return;
    // 1) troca da ligação, se ainda não foi feita
    if (String(t.values[iMP + 1][iLig]).trim() !== 'Fluxo principal') {
      if (i99 < 0 || String(t.values[i99 + 1][iLig]).trim() !== 'Fluxo principal') return;
      const m = /^(?:'((?:[^']|'')+)'|([^!]+))!\$?([A-Z]+)\$?(\d+)/.exec(t.address || '');
      if (!m) return;
      const folhaNome = (m[1] || m[2]).replace(/''/g, "'");
      const col0 = colNum(m[3]), lin0 = Number(m[4]);
      const celula = (i) => colLetra(col0 + iLig) + (lin0 + 1 + i);
      await api('PATCH', wb() + folha(folhaNome) + "/range(address='" + celula(i99) + "')", { values: [['']] });
      await api('PATCH', wb() + folha(folhaNome) + "/range(address='" + celula(iMP) + "')", { values: [['Fluxo principal']] });
      t = await lerTabela('tbContasBanco');
      ({ i99, iMP } = achar(t.values));
      const okMP = iMP >= 0 && String(t.values[iMP + 1][iLig]).trim() === 'Fluxo principal';
      const ok99 = i99 >= 0 && String(t.values[i99 + 1][iLig] || '').trim() === '';
      if (!okMP || !ok99) return;
      localStorage.setItem(chaveTroca, 'trocada');
      avisoMigracao = 'Conta da família agora é o Mercado Pago; o 99Pay ficou como conta comum.';
    } else if (!localStorage.getItem(chaveTroca)) {
      localStorage.setItem(chaveTroca, 'ok');
    }
    // 2) correção da base, uma vez por ano, só onde estiver errado
    if (localStorage.getItem(chaveBase) || iSaldo < 0) return;
    const painel = await lerRange('Painel!B5:N25');
    const alvo = painel[1] && typeof painel[1][6] === 'number' ? painel[1][6] : null;
    if (alvo === null) return;
    const saldoMP = Number(t.values[iMP + 1][iSaldo]) || 0;
    const diferenca = Math.round((saldoMP - alvo) * 100) / 100;
    const linha99 = i99 >= 0 ? t.values[i99 + 1] : null;
    const precisaZerar99 = !!linha99 && String(linha99[iLig] || '').trim() === ''
      && (iDataSaldo < 0 || !linha99[iDataSaldo]);
    if (Math.abs(diferenca) <= 0.005 && !precisaZerar99) {
      localStorage.setItem(chaveBase, 'ok');
      return;
    }
    const agora = new Date();
    const serie = paraSerie(agora) + (agora.getHours() * 3600 + agora.getMinutes() * 60 + agora.getSeconds()) / 86400;
    if (Math.abs(diferenca) > 0.005) {
      const mov = await lerTabela('tbMovContas');
      const mc = mov.values[0] || [];
      const mConta = mc.indexOf('Conta'), mTipo = mc.indexOf('Tipo'),
        mDesc = mc.indexOf('Descrição'), mValor = mc.indexOf('Valor'), mData = mc.indexOf('Data');
      const informados = mov.values.slice(1)
        .filter((l) => String(l[mConta]).trim() === 'Mercado Pago' && String(l[mTipo]).trim() === 'Saldo informado')
        .sort((a, b) => (Number(a[mData]) || 0) - (Number(b[mData]) || 0));
      const ultimo = informados[informados.length - 1];
      const jaAjustado = ultimo && String(ultimo[mDesc] || '').trim() === MARCA_AJUSTE_BASE;
      if (!jaAjustado) {
        const baseAtual = ultimo ? Number(ultimo[mValor]) || 0 : 0;
        // cartão = base + componente do Fluxo (na data de hoje); para o
        // cartão virar o alvo, a base sobe o que falta: alvo − cartão.
        const novaBase = Math.round((baseAtual + (alvo - saldoMP)) * 100) / 100;
        await inserirMovConta({ Data: serie, Conta: 'Mercado Pago', Tipo: 'Saldo informado',
          'Descrição': MARCA_AJUSTE_BASE, Valor: novaBase });
      }
    }
    if (precisaZerar99) {
      await inserirMovConta({ Data: serie, Conta: '99Pay', Tipo: 'Saldo informado',
        'Descrição': MARCA_AJUSTE_BASE, Valor: 0 });
    }
    // confere relendo: cartão do Mercado Pago = saldo do Painel e 99Pay com saldo informado
    const conf = await lerTabela('tbContasBanco');
    const pos = achar(conf.values);
    const saldoConf = pos.iMP >= 0 ? Number(conf.values[pos.iMP + 1][iSaldo]) || 0 : null;
    const okMP = saldoConf !== null && Math.abs(saldoConf - alvo) <= 0.005;
    const ok99 = !precisaZerar99 || (pos.i99 >= 0 && iDataSaldo >= 0 && !!conf.values[pos.i99 + 1][iDataSaldo]);
    if (okMP && ok99) {
      localStorage.setItem(chaveBase, 'corrigida');
      avisoMigracao = 'Saldo do Mercado Pago ajustado para bater com o saldo em conta; 99Pay zerado.';
    } else {
      avisoMigracao = 'Ajuste do saldo do Mercado Pago gravado, mas a conferência ainda não bateu. Avise o assistente.';
    }
  }

  // ---------- ligação entre os anos (ex.: 2026 → 2027) ----------
  // 1) O saldo inicial do ano novo (Config!C6) = "Fluxo de Caixa Líquido" de dezembro do ano anterior (Orçamento!P27).
  // 2) Compra no cartão lançada no ano anterior com parcela no ano novo é copiada para o Cartão do ano novo
  //    (anti-duplicado por contagem, ver abaixo). Só acrescenta; nunca apaga nem altera nada no ano novo.
  // 3) Fechamento editável de dezembro do ano anterior (linha "Cartão|AAAA-12" da tbCartoes) é copiado
  //    para a planilha nova, se ainda não existir lá: é ele que monta o início do período da fatura
  //    de janeiro (ex.: corte 15 em dez/2026 → fatura de jan/2027 começa em 15/12, não no padrão).
  // Roda até o fim de fevereiro do ano novo, a cada abertura/atualização e logo
  // depois de uma gravação. Sem espera longa: um lançamento pulado (ex.: por uma
  // versão antiga da conferência) precisa atravessar na próxima abertura, não
  // 20 minutos depois. Só há uma trava curta anti-repetição e contra rodar
  // duas ligações ao mesmo tempo (ver ligarAnos abaixo).
  const idsArq = {};
  async function idDe(p) {
    if (!idsArq[p.ano]) idsArq[p.ano] = (await api('GET', '/me/drive/root:/' + encodeURIComponent(p.caminho) + '?$select=id', undefined, 0, true)).id;
    return '/me/drive/items/' + idsArq[p.ano] + '/workbook';
  }
  let ligacaoRodando = null, ligacaoRepetir = false;
  async function ligarAnos(forcar) {
    if (modo !== 'onedrive') return null;
    if (ligacaoRodando) { if (forcar) ligacaoRepetir = true; return ligacaoRodando; }
    const ult = Number(localStorage.getItem('ligacaoEm') || 0);
    if (!forcar && Date.now() - ult < 60e3) return null;
    ligacaoRodando = (async () => {
      let r = null;
      do {
        ligacaoRepetir = false;
        localStorage.setItem('ligacaoEm', String(Date.now()));
        try {
          r = await ligarAnosInterno();
          localStorage.setItem('ligacaoDiag', JSON.stringify({ em: new Date().toISOString(), ok: true, diag: r && r.diag || null, compras: r && r.compras || 0, erroSaldo: r && r.erroSaldo || null }));
        } catch (e) {
          localStorage.setItem('ligacaoDiag', JSON.stringify({ em: new Date().toISOString(), ok: false, erro: String(e && e.message || e).slice(0, 200) }));
          throw e;
        }
      } while (ligacaoRepetir);
      return r;
    })().finally(() => { ligacaoRodando = null; });
    return ligacaoRodando;
  }
  async function ligarAnosInterno() {
    const hoje = new Date(), ps = cfg.planilhas.slice().sort((a, b) => a.ano - b.ano);
    const res = { saldo: null, compras: 0, fechamentos: 0, ano: null, mudouAberta: false };
    for (let k = 0; k + 1 < ps.length; k++) {
      const ant = ps[k], nov = ps[k + 1];
      if (nov.ano !== ant.ano + 1 || hoje >= new Date(nov.ano, 2, 1) || hoje < new Date(ant.ano, 10, 1)) continue;
      const wa = await idDe(ant), wn = await idDe(nov);
      const g = (w, s, a) => api('GET', w + folha(s) + "/range(address='" + a + "')?$select=values", undefined, 0, true).then((r) => r.values[0][0]);
      // 1) saldo (falha aqui não pode travar a cópia das compras)
      try {
        const dez = await g(wa, 'Orçamento', 'P27'), c6 = await g(wn, 'Config', 'C6');
        if (typeof dez === 'number' && (typeof c6 !== 'number' || Math.abs(dez - c6) >= 0.005)) {
          const v = Math.round(dez * 100) / 100;
          await api('PATCH', wn + folha('Config') + "/range(address='C6')", { values: [[v]] }, 0, true);
          res.saldo = { de: typeof c6 === 'number' ? c6 : 0, para: v };
        }
      } catch (e) { res.erroSaldo = String(e && e.message || e).slice(0, 140); }
      // 2) compras do cartão com parcelas no ano novo
      const ta = await api('GET', wa + "/tables('tbCartao')/range?$select=values", undefined, 0, true);
      const tn = await api('GET', wn + "/tables('tbCartao')/range?$select=values,address", undefined, 0, true);
      const ca = ta.values[0], cn = tn.values[0];
      const ia = (h) => ca.indexOf(h), inn = (h) => cn.indexOf(h);
      if ([ia('Data'), ia('Descrição'), ia('Cartão'), ia('IdxFim'), inn('Data'), inn('Descrição'), inn('Cartão')].some((x) => x < 0)) continue;
      // Anti-duplicado por contagem: a chave detalhada (valor/categoria/parcelas)
      // distingue lançamentos divididos com mesma data+descrição+cartão (ex.:
      // Americanas 85,00/64,96/10,00), mas a cópia só acontece se a planilha nova
      // tiver MENOS ocorrências da chave básica do que a antiga — assim, se um
      // campo foi ajustado só na nova (valor, categoria, ajuste de fatura), a
      // compra não é recopiada. Ajuste/envelope/índices ficam fora da chave.
      const txt = (l, i, h) => String(l[i(h)] ?? '').trim().toLowerCase();
      const num = (l, i, h) => { const v = Number(l[i(h)]); return Number.isFinite(v) ? Math.round(v * 100) : ''; };
      const chaveBase = (l, i) => Math.round(Number(l[i('Data')]) || 0) + '|' + txt(l, i, 'Descrição') + '|' + txt(l, i, 'Cartão');
      const chave = (l, i) => chaveBase(l, i) + '|' + num(l, i, 'Valor parcela') + '|' + txt(l, i, 'Categoria') + '|' + num(l, i, 'Parcelas');
      const limite = nov.ano * 12 + 1;
      // Candidata se qualquer índice aponta pro ano novo (IdxFim, IdxIni ou o
      // ajuste da 1ª fatura): se uma fórmula da planilha antiga devolver vazio
      // numa categoria, a compra não fica presa no ano velho.
      const serieLimite = paraSerie(new Date(nov.ano, 0, 1));
      const candidatas = ta.values.slice(1).filter((l) => typeof l[ia('Data')] === 'number' && String(l[ia('Descrição')] || '').trim()
        && (Number(l[ia('IdxFim')]) >= limite || Number(l[ia('IdxIni')]) >= limite
          || (ia('Ajuste 1ª fatura') >= 0 && Number(l[ia('Ajuste 1ª fatura')]) >= serieLimite)));
      const jaDetalhe = new Map(), jaBase = new Map();
      tn.values.slice(1).forEach((l) => {
        jaDetalhe.set(chave(l, inn), (jaDetalhe.get(chave(l, inn)) || 0) + 1);
        jaBase.set(chaveBase(l, inn), (jaBase.get(chaveBase(l, inn)) || 0) + 1);
      });
      // 1ª passada: casa cópias idênticas pela chave detalhada.
      const restantes = candidatas.filter((l) => {
        const cd = chave(l, ia);
        if ((jaDetalhe.get(cd) || 0) > 0) {
          jaDetalhe.set(cd, jaDetalhe.get(cd) - 1);
          jaBase.set(chaveBase(l, ia), (jaBase.get(chaveBase(l, ia)) || 0) - 1);
          return false;
        }
        return true;
      });
      // 2ª passada: cópias restantes na nova (mesma chave básica, campo ajustado)
      // contam como já copiadas; só atravessa o excedente de ocorrências.
      const excedente = new Map();
      restantes.forEach((l) => excedente.set(chaveBase(l, ia), (excedente.get(chaveBase(l, ia)) || 0) + 1));
      excedente.forEach((qtd, cb) => excedente.set(cb, Math.max(0, qtd - (jaBase.get(cb) || 0))));
      const faltam = restantes.filter((l) => {
        const cb = chaveBase(l, ia);
        if ((excedente.get(cb) || 0) <= 0) return false;
        excedente.set(cb, excedente.get(cb) - 1);
        return true;
      });
      res.diag = { candidatas: candidatas.length, faltam: faltam.length,
        exemplos: faltam.slice(0, 5).map((l) => String(l[ia('Descrição')]) + ' ' + l[ia('Valor parcela')]) };
      if (faltam.length) {
        // colunas calculadas do ano novo vão vazias (o Excel preenche)
        const m = /!\$?([A-Z]+)\$?(\d+)/.exec(tn.address), lin = Number(m[2]) + 1, c0 = colNum(m[1]);
        const end = m[1] + lin + ':' + colLetra(c0 + cn.length - 1) + lin;
        const fs = (await api('GET', wn + folha('Cartão') + "/range(address='" + end + "')?$select=formulas", undefined, 0, true)).formulas[0];
        const calc = fs.map((f) => typeof f === 'string' && f.startsWith('='));
        const linhas = faltam.map((l) => cn.map((h, i) => (calc[i] ? null : (ia(h) >= 0 ? l[ia(h)] : ''))));
        await api('POST', wn + "/tables('tbCartao')/rows/add", { values: linhas }, 0, true);
        res.compras += linhas.length;
      }
      // 3) fechamentos de dezembro do ano anterior que ainda não existem na planilha nova
      try {
        const caA = await api('GET', wa + "/tables('tbCartoes')/range?$select=values", undefined, 0, true);
        const caN = await api('GET', wn + "/tables('tbCartoes')/range?$select=values,address", undefined, 0, true);
        const ha = caA.values[0], hn = caN.values[0];
        const ih = (cab, h) => cab.indexOf(h);
        if (ih(ha, 'Cartão') >= 0 && ih(ha, 'Fechamento') >= 0 && ih(hn, 'Cartão') >= 0) {
          const sufixo = '|' + ant.ano + '-12';
          const jaTem = new Set(caN.values.slice(1).map((l) => String(l[ih(hn, 'Cartão')] || '')));
          const faltamF = caA.values.slice(1).filter((l) => {
            const nome = String(l[ih(ha, 'Cartão')] || ''), dia = Number(l[ih(ha, 'Fechamento')]);
            if (!nome.endsWith(sufixo) || !Number.isInteger(dia) || dia < 1 || dia > 31 || jaTem.has(nome)) return false;
            jaTem.add(nome); // se a planilha antiga tiver a linha repetida, copia uma só
            return true;
          });
          if (faltamF.length) {
            // colunas calculadas da planilha nova vão vazias (o Excel preenche), como nas compras
            const m = /!\$?([A-Z]+)\$?(\d+)/.exec(caN.address), lin = Number(m[2]) + 1, c0 = colNum(m[1]);
            const end = m[1] + lin + ':' + colLetra(c0 + hn.length - 1) + lin;
            const aba = caN.address.split('!')[0].replace(/^'|'$/g, '').replace(/''/g, "'");
            const fs = (await api('GET', wn + folha(aba) + "/range(address='" + end + "')?$select=formulas", undefined, 0, true)).formulas[0];
            const calc = fs.map((f) => typeof f === 'string' && f.startsWith('='));
            const linhas = faltamF.map((l) => hn.map((h, i) => (calc[i] ? null : (ih(ha, h) >= 0 ? l[ih(ha, h)] : ''))));
            await api('POST', wn + "/tables('tbCartoes')/rows/add", { values: linhas }, 0, true);
            res.fechamentos += linhas.length;
          }
        }
      } catch (e) { /* fechamento de dezembro não pode travar saldo/compras; tenta de novo depois */ }
      res.ano = nov.ano;
      if ((res.saldo || res.compras || res.fechamentos) && String(planilha().ano) === String(nov.ano)) res.mudouAberta = true;
    }
    return res.saldo || res.compras || res.fechamentos ? res : null;
  }

  // ---------- carregar tudo ----------
  async function carregar() {
    if (modo === 'demo') {
      if (!raw) {
        const r = await fetch('demo-data.json', { cache: 'no-cache' });
        if (!r.ok) throw new Error('Demonstração indisponível aqui. Ligue o app à sua conta Microsoft (LEIAME.md, parte 1).');
        raw = await r.json();
      }
      return montarModelo(raw);
    }
    leituraFalhou = true;   // só volta a false se a leitura inteira der certo
    if (!sessao) await abrirSessao();
    let rs, ts;
    try {
      try { await migrarRecebido(); } catch (e) { /* não impede a leitura */ }
      try { await migrarMesada(); } catch (e) { /* não impede a leitura */ }
      try { await migrarContaFamilia(); } catch (e) { /* não impede a leitura */ }
      rs = await emLotes(RANGES, lerRange);
      ts = await emLotes(TABELAS, lerTabela);
    } finally {
      await fecharSessao();
    }
    raw = { ranges: {}, tables: {} };
    RANGES.forEach((a, i) => { raw.ranges[a] = rs[i]; });
    TABELAS.forEach((t, i) => { raw.tables[t] = ts[i]; });
    leituraFalhou = false;
    try { localStorage.setItem('ultimoRaw-' + planilha().ano, JSON.stringify(raw)); localStorage.removeItem('ultimoRaw'); } catch (e) { /* cheio */ }
    return montarModelo(raw);
  }
  function ultimoSalvo() {
    try { const r = JSON.parse(localStorage.getItem('ultimoRaw-' + planilha().ano)); return r ? montarModelo(r) : null; } catch (e) { return null; }
  }

  // ---------- gravar ----------
  async function colunasCalculadas(tabela) {
    if (calcCache[tabela]) return calcCache[tabela];
    // fórmulas da primeira linha de dados: coluna com fórmula = calculada (o app nunca grava nela)
    const p = posTabela(tabela), n = raw.tables[tabela].values[0].length, lin = p.lin0 + 1;
    const end = colLetra(p.col0) + lin + ':' + colLetra(p.col0 + n - 1) + lin;
    const r = await api('GET', wb() + folha(p.folha) + "/range(address='" + end + "')?$select=formulas");
    calcCache[tabela] = r.formulas[0].map((f) => typeof f === 'string' && f.startsWith('='));
    return calcCache[tabela];
  }
  // Monta a linha só com as colunas de digitar; as calculadas vão como null (o Excel preenche).
  function linhaPara(tabela, obj, calc) {
    const cab = raw.tables[tabela].values[0];
    return cab.map((h, i) => (calc && calc[i]) ? null : (h in obj ? obj[h] : ''));
  }

  // ---------- endereço das células de uma tabela ----------
  // A tabela vem lida com o endereço da aba (ex.: "Cadastro!B6:P46"). Com ele o app grava direto nas
  // células pelo caminho worksheets/range(address=...), o jeito documentado da Microsoft para alterar valores.
  const colNum = (s) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const colLetra = (n) => { let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
  function posTabela(tabela) {
    const ad = (raw.tables[tabela] || {}).address || '';
    const m = /^(?:'((?:[^']|'')+)'|([^!]+))!\$?([A-Z]+)\$?(\d+)/.exec(ad);
    if (!m) throw new Error('Não achei o endereço da tabela ' + tabela + '. Toque em Atualizar e tente de novo.');
    return { folha: (m[1] || m[2]).replace(/''/g, "'"), col0: colNum(m[3]), lin0: Number(m[4]) };
  }
  const igual = (a, b) => {
    const va = a === null || a === undefined ? '' : a, vb = b === null || b === undefined ? '' : b;
    if (typeof va === 'number' && typeof vb === 'number') return Math.abs(va - vb) < 1e-6;
    return String(va).trim() === String(vb).trim();
  };
  // Lê a linha como ela está agora na planilha e confere com o que o app leu antes.
  // Se alguém mexeu na planilha nesse meio tempo, não grava (para nunca escrever na linha errada).
  async function conferirLinha(tabela, indice, calc) {
    const p = posTabela(tabela), cab = raw.tables[tabela].values[0], lin = p.lin0 + 1 + indice;
    const end = colLetra(p.col0) + lin + ':' + colLetra(p.col0 + cab.length - 1) + lin;
    const agora = (await api('GET', wb() + folha(p.folha) + "/range(address='" + end + "')?$select=values")).values[0];
    const antes = raw.tables[tabela].values[indice + 1];
    const ok = cab.every((h, i) => (calc && calc[i]) || igual(agora[i], antes[i]));
    if (!ok) throw new Error('A planilha mudou desde a última leitura. Toque em Atualizar (↻) e faça de novo.');
  }
  // Grava só as colunas pedidas (de digitar), em blocos de colunas vizinhas. Fórmulas nunca são tocadas.
  async function gravarCelulas(tabela, indice, porColuna, calc) {
    const p = posTabela(tabela), lin = p.lin0 + 1 + indice;
    const ks = Object.keys(porColuna).map(Number).filter((k) => !(calc && calc[k])).sort((a, b) => a - b);
    let i = 0;
    while (i < ks.length) {
      let j = i;
      while (j + 1 < ks.length && ks[j + 1] === ks[j] + 1) j++;
      const a = ks[i], b = ks[j];
      const end = colLetra(p.col0 + a) + lin + ':' + colLetra(p.col0 + b) + lin;
      await api('PATCH', wb() + folha(p.folha) + "/range(address='" + end + "')", { values: [ks.slice(i, j + 1).map((k) => porColuna[k])] });
      i = j + 1;
    }
  }

  async function adicionar(tabela, obj) {
    if (modo === 'demo') {
      const cab = raw.tables[tabela].values[0];
      raw.tables[tabela].values.push(cab.map((h) => (h in obj ? obj[h] : '')));
      return;
    }
    const calc = await colunasCalculadas(tabela);
    const cab = raw.tables[tabela].values[0];
    // reaproveita a primeira linha vazia da tabela, se houver
    const vals = raw.tables[tabela].values;
    const entradas = calc.map((c, i) => (c ? -1 : i)).filter((i) => i >= 0);
    const vazia = vals.slice(1).findIndex((r) => entradas.every((i) => r[i] === '' || r[i] === null));
    if (vazia >= 0) {
      await conferirLinha(tabela, vazia, calc);
      const porColuna = {};
      entradas.forEach((i) => { porColuna[i] = cab[i] in obj ? obj[cab[i]] : ''; });
      await gravarCelulas(tabela, vazia, porColuna, calc);
    } else {
      await api('POST', wb() + "/tables('" + tabela + "')/rows/add", { values: [linhaPara(tabela, obj, calc)] });
    }
  }

  // Altera colunas de digitar de uma linha que já existe.
  async function alterar(tabela, indice, campos) {
    const cab = raw.tables[tabela].values[0];
    const desconhecida = Object.keys(campos).find((k) => !cab.includes(k));
    if (desconhecida) throw new Error('A coluna "' + desconhecida + '" não existe em ' + tabela + '.');
    if (modo === 'demo') {
      Object.entries(campos).forEach(([k, v]) => { raw.tables[tabela].values[indice + 1][cab.indexOf(k)] = v; });
      return;
    }
    const calc = await colunasCalculadas(tabela);
    const calcPedida = Object.keys(campos).find((k) => calc[cab.indexOf(k)]);
    if (calcPedida) throw new Error('A coluna "' + calcPedida + '" é calculada pela planilha e não pode ser alterada.');
    await conferirLinha(tabela, indice, calc);
    const porColuna = {};
    Object.entries(campos).forEach(([k, v]) => { porColuna[cab.indexOf(k)] = v; });
    await gravarCelulas(tabela, indice, porColuna, calc);
  }

  // "Apagar" sem tirar a linha da tabela: limpa só as colunas de digitar (as fórmulas ficam).
  async function limpar(tabela, indice) {
    const cab = raw.tables[tabela].values[0];
    if (modo === 'demo') { raw.tables[tabela].values[indice + 1] = cab.map(() => ''); return; }
    const calc = await colunasCalculadas(tabela);
    await conferirLinha(tabela, indice, calc);
    const porColuna = {};
    cab.forEach((h, i) => { if (!calc[i]) porColuna[i] = ''; });
    await gravarCelulas(tabela, indice, porColuna, calc);
  }

  async function apagar(tabela, indice) {
    if (modo === 'demo') { raw.tables[tabela].values.splice(indice + 1, 1); return; }
    await conferirLinha(tabela, indice, await colunasCalculadas(tabela));
    await api('DELETE', wb() + "/tables('" + tabela + "')/rows/itemAt(index=" + indice + ')');
  }

  async function mudarMes(serie) {
    if (modo === 'demo') return false;
    await api('PATCH', wb() + folha('Painel') + "/range(address='N2')", { values: [[serie]] });
    return true;
  }

  function trocarAno(ano) {
    localStorage.setItem('ano', String(ano)); localStorage.setItem('anoEm', String(new Date().getFullYear()));
    itemId = null; sessao = null; raw = null;
  }
  function usarDemo(sim) { localStorage.setItem('modoDemo', sim ? '1' : '0'); }

  // ---------- modelo para as telas ----------
  function tabela(r, nome) {
    const v = (r.tables[nome] || { values: [[]] }).values;
    const cab = v[0];
    return v.slice(1).map((linha, i) => {
      const o = { _i: i };
      cab.forEach((h, k) => { o[h] = linha[k]; });
      return o;
    }).filter((o) => cab.some((h) => o[h] !== '' && o[h] !== null));
  }
  const num = (x) => (typeof x === 'number' ? x : 0);
  // O Excel online escreve milhar com vírgula ("R$ 8,848"); volta para o jeito brasileiro ("R$ 8.848").
  const txt = (s) => String(s == null ? '' : s).replace(/(\d),(\d{3})(?!\d)/g, '$1.$2').replace(/(\d),(\d{3})(?!\d)/g, '$1.$2');

  function montarModelo(r) {
    const R = r.ranges;
    const P = R['Painel!B5:N25'];
    const C = R['Compromissos!B4:M5'][1];
    const mesRef = R['Painel!N2'][0][0];
    const envelopes = [];
    for (let k = 11; k < P.length && P[k][0] && P[k][0] !== 'Total'; k++) {
      // Envelope sem limite e sem gasto no mês (ex.: Aniversário Miguel fora de nov/dez) não aparece.
      if (!num(P[k][1]) && !num(P[k][2])) continue;
      envelopes.push({ nome: P[k][0], limite: num(P[k][1]), gasto: num(P[k][2]), restante: num(P[k][3]), uso: num(P[k][4]) });
    }
    const pagar = R['Compromissos!B9:I80'].filter((x) => x[1] !== '' && typeof x[5] === 'number')
      .map((x) => ({ venc: x[0], desc: x[1], parcela: x[2], categoria: x[3], credor: x[4], valor: x[5], status: x[6], prazo: x[7] }));
    const receber = R['Compromissos!K9:P40'].filter((x) => x[1] !== '' && typeof x[3] === 'number')
      .map((x) => ({ data: x[0], desc: x[1], categoria: x[2], previsto: x[3], recebido: num(x[4]), status: x[5] }));
    const M = R['Compromissos!R8:S13'];
    const O = R['Orçamento!B6:P34'];
    const linhaO = (row) => O[row - 6].slice(3, 15).map(num);
    const nomesGrupos = ['Habitação', 'Renegociação Dívidas', 'Saúde', 'Transporte', 'Despesas Pessoais', 'Miguel', 'Lazer', 'Outros',
      'Despesas Temporárias / Variáveis'];
    const grupos = R['Orçamento!B37:P187'].filter((x) => nomesGrupos.includes(x[0]))
      .map((x) => ({ nome: x[0] === 'Despesas Temporárias / Variáveis' ? 'Variáveis' : x[0], valores: x.slice(3, 15).map(num) }));

    return {
      modo, geradoEm: r.geradoEm || null, mesRef,
      painel: {
        receitas: num(P[1][0]), despesas: num(P[1][1]), sobra: num(P[1][3]), saldo: num(P[1][6]), faturas: num(P[1][9]),
        caixinha: num(P[1][12]), txtSobra: txt(P[2][3]), txtSaldo: txt(P[2][6]), txtFaturas: txt(P[2][9]), txtCaixinha: txt(P[2][12]),
        aPagar: num(P[5][0]), atrasado: num(P[5][1]), faltaReceber: num(P[5][3]), txtAPagar: txt(P[6][0]), txtAtraso: txt(P[6][1]), txtReceber: txt(P[6][3])
      },
      envelopes,
      compromissos: { total: num(C[3]), pago: num(C[4]), pendente: num(C[5]), atrasado: num(C[6]), aindaGastar: num(C[7]),
        previsto: num(C[9]), recebido: num(C[10]), falta: num(C[11]) },
      pagar, receber,
      mesada: { mesada: num(M[1][1]), cartao: num(M[2][1]), sobra: num(M[3][1]), sextas: num(M[4][1]), porSexta: num(M[5][1]) },
      orcamento: { meses: O[0].slice(3, 15), anterior: linhaO(10), renda: linhaO(12), aplicacao: linhaO(16), despesas: linhaO(22),
        sobra: linhaO(26), liquido: linhaO(27), taxa: linhaO(33), grupos },
      fluxo: tabela(r, 'tbFluxo'), compras: tabela(r, 'tbCartao'), contas: tabela(r, 'tbContas'), avulsos: tabela(r, 'tbAvulsos'),
      ajustes: tabela(r, 'tbAjustes'), categorias: tabela(r, 'tbCategorias'), cartoes: tabela(r, 'tbCartoes'),
      envelopesCfg: tabela(r, 'tbEnvelopes'), tipos: tabela(r, 'tbTipos').map((t) => t['Tipo de lançamento']),
      contasBanco: tabela(r, 'tbContasBanco'), movContas: tabela(r, 'tbMovContas')
    };
  }


  // ---------- Extras (comissões, operação radar, balcão, diárias) — piloto 21/12/2026 ----------
  // Tabela nova tbExtrasClaude numa aba nova "Extras Muse", criada pelo app na primeira
  // abertura da tela. A aba "Extras" já existia nas planilhas com outro cadastro do Lucas
  // (A:J e L:U ocupados) e NUNCA é usada nem alterada por este código.
  // Não toca em nenhuma tabela/fórmula existente. Linhas-semente só na planilha de 2026;
  // a leitura junta as duas planilhas e deduplica pela Chave.
  const EXTRAS_ABA = 'Extras Muse';
  const EXTRAS_CAB = ['Chave','Tipo','Descrição','Período','Valor','Status','Publicado em','Portaria','Previsão','Obs'];
  // Correção do Lucas (21/12/2026): diária é do próprio mês de recebimento e
  // publicação de diária no DOE não interessa — vale o lançamento confirmado
  // na lista da operação. Janeiro/2027: UMA diária de R$ 1.005,62 (2 fds,
  // 7 diárias), confirmada, recebida em janeiro. Os seeds antigos duplicavam
  // esse valor ("Diárias novembro" publicado/previsão jan + "Diárias janeiro"
  // previsão fev); a migração em carregarExtras() funde os dois já gravados
  // nesta linha única, sem apagar dado e sem tocar em outras abas.
  const DIARIA_JAN = ['diaria-2027-01','Diária','Diárias janeiro (2 fds, 7 diárias)','2027-01',1005.62,'planejado','','','2027-01','Livre de imposto. Confirmado na lista da operação'];
  const EXTRAS_SEED = [
    ['comissao-2026-10-20','Comissão','Comissão Quixadá 20–22/10','2026-10',702,'publicado','2026-11-05','','2027-01','Bruto, incide IR. Folha nov/2026 antecipada (corte 04/11): publicada 05/11, cai na folha de dez/2026, paga 01/01/2027'],
    ['operacao-2026-10','Operação','Operações outubro','2026-10',2275,'publicado','2026-12-02','2762','2027-01','Bruto, incide IR. Feitas em out, publicadas em dez, folha dez, pago 01/01/2027'],
    ['comissao-2026-11-24','Comissão','Comissão Quixadá 24–26/11','2026-11',702,'publicado','2026-12-07','2948','2027-02','Bruto, incide IR. Folha dez/2026 antecipada (corte 04/12): publicada 07/12, cai na folha de jan/2027, paga em fev'],
    ['operacao-2026-12','Operação','Operações dezembro (12 coord + 8 membro)','2026-12',3276,'planejado','','','2027-03','Bruto, incide IR. Folha fev, pago 01/03'],
    ['operacao-2027-01','Operação','Operações janeiro (6 radar + 14 balcão)','2027-01',3659.50,'planejado','','','2027-04','Bruto, incide IR. Folha mar, pago 01/04'],
    // Comissões informadas pelo Lucas em 21/12/2026 (R$ 702 cada): uma já
    // realizada em dez/2026 aguardando publicação (esperada até 10/01/2027)
    // e o padrão alternado planejado de 2027 (2 em jan, 1 em fev, 2 em mar,
    // 1 em abr, 2 em mai; ter–qui nas últimas semanas do mês). Previsão pela
    // regra dele: feita em M, publicada até dia 10 de M+1, folha de M+1,
    // recebe em M+2.
    ['comissao-2026-12-15','Comissão','Comissão Quixadá 15–17/12','2026-12',702,'planejado','','','2027-02','Bruto, incide IR. Realizada, aguardando publicação (esperada até 10/01/2027); folha jan, recebe fev'],
    ['comissao-2027-01-19','Comissão','Comissão Quixadá 19–21/01','2027-01',702,'planejado','','','2027-03','Bruto, incide IR. Planejada; publicação esperada até 10/02, folha fev, recebe mar'],
    ['comissao-2027-01-26','Comissão','Comissão Quixadá 26–28/01','2027-01',702,'planejado','','','2027-03','Bruto, incide IR. Planejada; publicação esperada até 10/02, folha fev, recebe mar'],
    ['comissao-2027-02','Comissão','Comissão Quixadá fevereiro (última semana)','2027-02',702,'planejado','','','2027-04','Bruto, incide IR. Planejada; publicação esperada até 10/03, folha mar, recebe abr'],
    ['comissao-2027-03-a','Comissão','Comissão Quixadá março (1ª)','2027-03',702,'planejado','','','2027-05','Bruto, incide IR. Planejada; publicação esperada até 10/04, folha abr, recebe mai'],
    ['comissao-2027-03-b','Comissão','Comissão Quixadá março (2ª)','2027-03',702,'planejado','','','2027-05','Bruto, incide IR. Planejada; publicação esperada até 10/04, folha abr, recebe mai'],
    ['comissao-2027-04','Comissão','Comissão Quixadá abril (última semana)','2027-04',702,'planejado','','','2027-06','Bruto, incide IR. Planejada; publicação esperada até 10/05, folha mai, recebe jun'],
    ['comissao-2027-05-a','Comissão','Comissão Quixadá maio (1ª)','2027-05',702,'planejado','','','2027-07','Bruto, incide IR. Planejada; publicação esperada até 10/06, folha jun, recebe jul'],
    ['comissao-2027-05-b','Comissão','Comissão Quixadá maio (2ª)','2027-05',702,'planejado','','','2027-07','Bruto, incide IR. Planejada; publicação esperada até 10/06, folha jun, recebe jul'],
    DIARIA_JAN.slice(),
  ];
  let extrasCache = null;
  const extrasRefs = {}; // caminho do workbook -> { id, nome } reais da tabela (nome pode não ser tbExtras)
  // Erro legível por passo: a tela mostra isto; o resto do app não depende dos Extras.
  const erroExtras = (passo, e) => new Error('Extras — ' + passo + ': ' + String((e && e.message) || e).slice(0, 260));
  async function apiExtras(passo, metodo, caminho, corpo) {
    try { return await api(metodo, caminho, corpo, 0, true); }
    catch (e) { throw erroExtras(passo, e); }
  }
  const refTabela = (t) => ({ id: t.id || t.name, nome: t.name || t.id });
  const caminhoTabela = (w, ref) => w + '/tables/' + encodeURIComponent(ref.id);
  // Folha do endereço de um range ("Extras!A1:J6" / "'Minha Aba'!B2:K9").
  const folhaDoEndereco = (ad) => {
    const m = /^(?:'((?:[^']|'')+)'|([^!]+))!/.exec(String(ad || ''));
    return m ? (m[1] || m[2]).replace(/''/g, "'") : '';
  };
  const cabExtrasOk = (vals) => {
    const cab = (vals && vals[0]) || [];
    return EXTRAS_CAB.every((h, k) => String(cab[k] == null ? '' : cab[k]).trim() === h);
  };
  // Lê o range de uma tabela SOMENTE se ela estiver na aba Extras Muse e com o
  // cabeçalho dos Extras. Tabela de outro cadastro (ex.: uma tabela antiga
  // de 13º/férias em outra aba) nunca é usada: devolve null e ela fica intacta.
  async function lerTabelaExtras(w, t) {
    const ref = refTabela(t);
    let r;
    try {
      r = await api('GET', caminhoTabela(w, ref) + '/range?$select=values,address', undefined, 0, true);
    } catch (e) { return null; }
    if (folhaDoEndereco(r.address) !== EXTRAS_ABA) return null;
    if (!cabExtrasOk(r.values)) return null;
    return { ref, range: r };
  }
  // Cria a tabela dos Extras no bloco A:J da aba Extras Muse. Nunca apaga nem
  // sobrescreve dados:
  // só escreve o cabeçalho se o bloco estiver vazio ou já for o nosso.
  async function criarTabelaExtras(w, colIni, linhas) {
    const colFim = colLetra(colNum(colIni) + EXTRAS_CAB.length - 1);
    const bloco = colIni + '1:' + colFim + '200';
    const cabOk = cabExtrasOk(linhas);
    const temConteudo = (linhas || []).some((l) => (l || []).some((c) => String(c == null ? '' : c).trim() !== ''));
    if (!cabOk && temConteudo) return null; // bloco ocupado por outro cadastro
    if (!cabOk) {
      await apiExtras('escrever o cabeçalho da aba Extras Muse', 'PATCH',
        w + folha(EXTRAS_ABA) + "/range(address='" + colIni + '1:' + colFim + "1')", { values: [EXTRAS_CAB] });
    }
    let ultima = 1;
    (linhas || []).forEach((l, i) => { if ((l || []).some((c) => String(c == null ? '' : c).trim() !== '')) ultima = i + 1; });
    // Linha de dados vazia no range derruba a criação (invalidRange): o range
    // vai só até a última linha com conteúdo.
    let criada = null, erroCriacao = null;
    try {
      criada = await api('POST', w + folha(EXTRAS_ABA) + '/tables/add',
        { address: colIni + '1:' + colFim + ultima, hasHeaders: true }, 0, true);
    } catch (e) { erroCriacao = e; }
    if (!criada && ultima === 1) {
      // Algumas planilhas recusam tabela só com cabeçalho: põe uma linha real
      // temporária, cria sobre 2 linhas e apaga a linha em seguida (se a
      // exclusão falhar, ela é ignorada na leitura pela Chave '__').
      await apiExtras('preparar a primeira linha da tabela Extras', 'PATCH',
        w + folha(EXTRAS_ABA) + "/range(address='" + colIni + '2:' + colFim + "2')",
        { values: [['__extras_init__', '', '', '', 0, 'planejado', '', '', '', '']] });
      try {
        criada = await api('POST', w + folha(EXTRAS_ABA) + '/tables/add',
          { address: colIni + '1:' + colFim + '2', hasHeaders: true }, 0, true);
      } catch (e) { throw erroExtras('criar a tabela na aba Extras Muse (' + colIni + '1:' + colFim + '2)', e); }
      try {
        await api('DELETE', w + '/tables/' + encodeURIComponent(criada.id || criada.name) + '/rows/0', undefined, 0, true);
      } catch (e) { /* linha temporária fica, filtrada na leitura */ }
    }
    if (!criada) throw erroExtras('criar a tabela na aba Extras Muse (' + colIni + '1:' + colFim + ultima + ')', erroCriacao);
    // Rename opcional (falha se já houver uma tbExtrasClaude de outro cadastro);
    // a leitura usa o id/nome reais retornados, nunca um nome assumido.
    let t = criada;
    if (String(t.name).toLowerCase() !== 'tbextrasclaude') {
      try {
        const ren = await api('PATCH', w + '/tables/' + encodeURIComponent(t.id || t.name), { name: 'tbExtrasClaude' }, 0, true);
        if (ren && ren.name) t = ren;
      } catch (e) { /* segue com o nome real gerado */ }
    }
    const lida = await lerTabelaExtras(w, t);
    if (!lida) throw new Error('Extras — a tabela criada na aba Extras Muse não confirmou na leitura (' + bloco + ').');
    return lida;
  }
  async function garantirTbExtras(w) {
    // 1) A aba Extras Muse existe? (Nunca procurar tabela pelo nome no workbook
    //    inteiro: pode existir uma tabela de outro cadastro em outra aba,
    //    ex.: 13º/férias — foi o que a v34 leu por engano.)
    const listarAbas = async () => ((await apiExtras('listar abas da planilha', 'GET', w + '/worksheets?$select=id,name')) || {}).value || [];
    let abas = await listarAbas();
    if (!abas.some((a) => a.name === EXTRAS_ABA)) {
      await apiExtras('criar a aba Extras Muse', 'POST', w + '/worksheets/add', { name: EXTRAS_ABA });
      abas = await listarAbas();
      if (!abas.some((a) => a.name === EXTRAS_ABA)) throw new Error('Extras — criar a aba Extras Muse: a Microsoft não confirmou a aba nova.');
    }
    // 2) Tabelas DA aba Extras Muse: usa a que tiver o cabeçalho dos Extras.
    const naAba = ((await apiExtras('listar tabelas da aba Extras Muse', 'GET', w + folha(EXTRAS_ABA) + '/tables?$select=id,name')) || {}).value || [];
    for (const t of naAba) {
      const lida = await lerTabelaExtras(w, t);
      if (lida) { extrasRefs[w] = lida.ref; return lida; }
    }
    // 3) Nenhuma tabela nossa na aba: cria em A:J se o bloco estiver vazio ou
    //    já tiver o nosso cabeçalho exato. Se "Extras Muse" já existir com
    //    outro conteúdo, não sobrescreve nada e reporta o erro.
    const atual = await apiExtras('ler a aba Extras Muse', 'GET',
      w + folha(EXTRAS_ABA) + "/range(address='A1:J200')?$select=values");
    const criada = await criarTabelaExtras(w, 'A', (atual && atual.values) || []);
    if (criada) { extrasRefs[w] = criada.ref; return criada; }
    throw new Error('Extras — a aba Extras Muse já tem outro cadastro em A:J; nada foi alterado.');
  }
  // Linha de extra de verdade x resíduo da planilha (linhas de configuração lidas
  // junto, ex.: descrição "Sim"/"Não", valor 0, sem previsão — visto na v33).
  // Só ignora na leitura; nenhum dado da planilha é apagado ou alterado.
  const EXTRAS_TIPOS = { 'comissao': 'Comissão', 'diaria': 'Diária', 'operacao': 'Operação', 'balcao': 'Balcão' };
  const semAcento = (s) => String(s == null ? '' : s).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  function extraDaLinha(l, ano, i) {
    const chave = String((l && l[0]) == null ? '' : l[0]).trim();
    if (!chave || chave.startsWith('__')) return null;
    if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/i.test(chave)) return null; // Chave válida = slug
    const tipo = EXTRAS_TIPOS[semAcento(l[1])];
    if (!tipo) return null;
    // Chave dos Extras começa pelo tipo (comissao-/diaria-/operacao-/balcao-);
    // linha de outro cadastro (13º, férias etc.) não passa, mesmo se lida junto.
    const prefixo = semAcento(chave).split(/[-_]/)[0];
    if (EXTRAS_TIPOS[prefixo] !== tipo) return null;
    const desc = String(l[2] == null ? '' : l[2]).trim();
    if (!desc || /^(sim|nao)$/.test(semAcento(desc))) return null;
    if (/13\s*[ºo°]|decimo|ferias/.test(semAcento(desc))) return null;
    const status = semAcento(l[5]);
    if (!['planejado', 'publicado', 'recebido'].includes(status)) return null;
    const valor = Number(l[4]);
    if (!Number.isFinite(valor) || valor <= 0) return null;
    const periodo = String(l[3] == null ? '' : l[3]).trim();
    const previsao = String(l[8] == null ? '' : l[8]).trim();
    const mesOk = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
    if (!mesOk(periodo) && !mesOk(previsao)) return null; // sem período nem previsão = configuração
    if (valor === 0 && !mesOk(previsao)) return null; // zero sem previsão não é extra a receber
    const o = { _ano: ano, _i: i };
    EXTRAS_CAB.forEach((h, k) => { o[h] = l[k]; });
    o.Chave = chave; o.Tipo = tipo; o['Descrição'] = desc; o.Status = status; o.Valor = valor;
    return o;
  }
  // Migração idempotente da diária de janeiro/2027 (correção do Lucas
  // 21/12/2026), só na aba Extras Muse: a linha legada 'diaria-2026-11'
  // ("Diárias novembro", publicada no DOE) é marcada 'recebido' — sai da
  // tela e do total sem apagar o dado — e 'diaria-2027-01' é corrigida para
  // a forma confirmada (planejado, sem publicação/portaria, previsão
  // 2027-01) se ainda estiver na forma antiga (previsão fev/publicado).
  // Se 'diaria-2027-01' não existir, o seed a cria logo depois. Rodar de
  // novo com tudo já migrado não escreve nada; diária já marcada recebida
  // pelo Lucas nunca é ressuscitada.
  async function migrarDiariaJan(w, range, vals) {
    const m = /!\$?([A-Z]+)\$?(\d+)/.exec(range.address || '');
    const col0 = m ? colNum(m[1]) : 1, lin0 = m ? Number(m[2]) : 1;
    const escreverLinha = async (i, linha) => {
      const lin = lin0 + i;
      const ini = colLetra(col0) + lin, fim = colLetra(col0 + EXTRAS_CAB.length - 1) + lin;
      await apiExtras('migrar a diária de janeiro na aba Extras Muse', 'PATCH',
        w + folha(EXTRAS_ABA) + "/range(address='" + ini + ':' + fim + "')", { values: [linha] });
      vals[i] = linha;
    };
    const ignorar = async (i, l, motivo) => {
      if (semAcento(l[5]) === 'recebido') return;
      const nova = EXTRAS_CAB.map((h, k) => (l[k] == null ? '' : l[k]));
      nova[5] = 'recebido';
      nova[9] = (String(l[9] || '').trim() ? String(l[9]).trim() + ' · ' : '') + motivo;
      await escreverLinha(i, nova);
    };
    let janVisto = false;
    for (let i = 1; i < vals.length; i++) {
      const l = vals[i] || [];
      const chave = String(l[0] == null ? '' : l[0]).trim();
      if (chave === 'diaria-2026-11') {
        await ignorar(i, l, 'Duplicado da diária de janeiro/2027 — ignorado (publicação de diária no DOE não conta)');
      } else if (chave === 'diaria-2027-01') {
        if (janVisto) { await ignorar(i, l, 'Diária de janeiro/2027 duplicada — ignorada'); continue; }
        janVisto = true;
        if (semAcento(l[5]) === 'recebido') continue; // Lucas já deu baixa: não ressuscita
        const formaAntiga = String(l[3] || '').trim() !== '2027-01'
          || String(l[8] || '').trim() !== '2027-01'
          || semAcento(l[5]) === 'publicado'
          || String(l[6] || '').trim() !== '' || String(l[7] || '').trim() !== '';
        if (formaAntiga) await escreverLinha(i, DIARIA_JAN.slice());
      }
    }
    return vals;
  }
  // Migração idempotente da comissão 24-26/11/2026 (folhas nov/dez 2026
  // antecipadas pela Seplag; corte de publicação 04/12 p/ folha dezembro):
  // publicada 07/12/2026, não entra na folha de dezembro paga 01/01/2027 —
  // previsão correta é fevereiro/2027. Só corrige a Previsão gravada dessa
  // chave na aba Extras Muse; rodar de novo não escreve nada.
  async function migrarComissaoFolhaAntecipada(w, range, vals) {
    const m = /!\$?([A-Z]+)\$?(\d+)/.exec(range.address || '');
    const col0 = m ? colNum(m[1]) : 1, lin0 = m ? Number(m[2]) : 1;
    for (let i = 1; i < vals.length; i++) {
      const l = vals[i] || [];
      if (String(l[0] == null ? '' : l[0]).trim() !== 'comissao-2026-11-24') continue;
      if (semAcento(l[5]) === 'recebido') continue;
      if (String(l[8] || '').trim() === '2027-02') continue;
      const nova = EXTRAS_CAB.map((h, k) => (l[k] == null ? '' : l[k]));
      nova[8] = '2027-02';
      nova[9] = (String(l[9] || '').trim() ? String(l[9]).trim() + ' · ' : '')
        + 'Folha dez/2026 antecipada (corte 04/12): publicada 07/12, paga em fev/2027';
      const lin = lin0 + i;
      const ini = colLetra(col0) + lin, fim = colLetra(col0 + EXTRAS_CAB.length - 1) + lin;
      await apiExtras('migrar a previsão da comissão de novembro na aba Extras Muse', 'PATCH',
        w + folha(EXTRAS_ABA) + "/range(address='" + ini + ':' + fim + "')", { values: [nova] });
      vals[i] = nova;
    }
    return vals;
  }
  async function carregarExtras(forcar) {
    if (extrasCache && !forcar) return extrasCache;
    if (modo !== 'onedrive') { extrasCache = []; return extrasCache; }
    const porChave = {}, erros = [];
    for (const pl of cfg.planilhas) {
      try {
        const w = await idDe(pl);
        const { ref, range } = await garantirTbExtras(w);
        let vals = await migrarDiariaJan(w, range, (range.values || []).map((l) => (l || []).slice()));
        vals = await migrarComissaoFolhaAntecipada(w, range, vals);
        if (String(pl.ano) === '2026') {
          const existentes = new Set(vals.slice(1).map((l, i) => extraDaLinha(l, pl.ano, i)).filter(Boolean).map((o) => o.Chave));
          const novas = EXTRAS_SEED.filter((l) => !existentes.has(l[0]));
          if (novas.length) {
            try {
              await api('POST', caminhoTabela(w, ref) + '/rows/add', { values: novas }, 0, true);
            } catch (e) {
              // rows/add recusou (ex.: range da tabela inválido): grava nas células
              // logo após a última linha com conteúdo da aba.
              let ultima = 1;
              vals.forEach((l, i) => { if ((l || []).some((c) => String(c == null ? '' : c).trim() !== '')) ultima = i + 1; });
              const m = /!\$?([A-Z]+)\$?(\d+)/.exec(range.address || '');
              const c0 = m ? colNum(m[1]) : 1, lin0 = m ? Number(m[2]) : 1;
              const ini = colLetra(c0) + (lin0 + ultima);
              const fim = colLetra(c0 + EXTRAS_CAB.length - 1) + (lin0 + ultima + novas.length - 1);
              await apiExtras('gravar os extras iniciais na aba Extras Muse', 'PATCH',
                w + folha(EXTRAS_ABA) + "/range(address='" + ini + ':' + fim + "')",
                { values: novas });
            }
            vals = vals.concat(novas);
          }
        }
        vals.slice(1).forEach((l, i) => {
          const o = extraDaLinha(l, pl.ano, i);
          if (!o) return;
          const ant = porChave[o.Chave];
          const peso = (x) => x.Status === 'recebido' ? 2 : x.Status === 'publicado' ? 1 : 0;
          if (!ant || peso(o) >= peso(ant)) porChave[o.Chave] = o;
        });
      } catch (e) {
        erros.push('planilha ' + pl.ano + ' — ' + String((e && e.message) || e).slice(0, 260));
      }
    }
    const lista = Object.values(porChave);
    if (!lista.length && erros.length) throw new Error(erros.join(' · '));
    if (erros.length) lista._erro = erros.join(' · '); // parcial: mostra o que leu e o erro junto
    extrasCache = lista;
    return extrasCache;
  }
  async function marcarExtra(chave, status) {
    const lista = await carregarExtras();
    const o = lista.find((x) => x.Chave === chave);
    if (!o) throw new Error('Extra não encontrado: ' + chave);
    const pl = cfg.planilhas.find((p) => String(p.ano) === String(o._ano));
    const w = await idDe(pl);
    const { range: r } = await garantirTbExtras(w);
    const idx = (r.values || []).findIndex((l, i) => i > 0 && String(l[0]) === chave) - 1;
    if (idx < 0) throw new Error('Linha do extra sumiu da planilha. Atualize e tente de novo.');
    const m = /!\$?([A-Z]+)\$?(\d+)/.exec(r.address || '');
    const col0 = m ? colNum(m[1]) : 1, lin0 = m ? Number(m[2]) : 1;
    const cel = colLetra(col0 + EXTRAS_CAB.indexOf('Status')) + (lin0 + 1 + idx);
    if (folhaDoEndereco(r.address) !== EXTRAS_ABA) throw new Error('A tabela dos Extras não está na aba Extras Muse. Atualize e tente de novo.');
    await apiExtras('marcar o extra como ' + status, 'PATCH',
      w + folha(EXTRAS_ABA) + "/range(address='" + cel + "')", { values: [[status]] });
    extrasCache = null;
    return carregarExtras(true);
  }

  // token da conta Microsoft, para o servidor de lembretes conferir que é a conta dona das planilhas
  const tokenAtual = () => token();
  // true só quando os dados vieram da planilha agora (não da cópia guardada no aparelho)
  const temDados = () => modo === 'demo' || (raw !== null && !leituraFalhou);

  return { iniciar, entrar, sair, carregar, ultimoSalvo, adicionar, alterar, limpar, apagar, mudarMes, trocarAno, usarDemo, tokenAtual, pegarAvisoMigracao, temDados, ligarAnos,
    paraSerie, deSerie, planilha, carregarExtras, marcarExtra, ultimoErroRenovacao, get modo() { return modo; } };
})();
