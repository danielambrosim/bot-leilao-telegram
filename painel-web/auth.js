'use strict';
// Telas de autenticação: login, recuperar senha, e-mail enviado, nova senha, sucesso, link expirado.
// Depende de app.js (helpers $, enviar, iniciar). Contrato visual: docs/mockups/auth-leiloeiro.html

const VISTAS = ['login', 'recuperar', 'enviado', 'nova', 'sucesso', 'expirado'];
const FOCO = { login: '#login-usuario', recuperar: '#recuperar-usuario', nova: '#nova-senha' };
const PREFIXO_REDEFINIR = '#redefinir/';
const ESPERA_REENVIO_S = 60;
let tokenRecuperacao = null;
let identificadorRecuperacao = '';
let relogio = null;

function vista(nome) {
  document.querySelectorAll('#tela-login [data-vista]').forEach((e) => { e.hidden = e.dataset.vista !== nome; });
  document.querySelectorAll('#tela-login .a-alerta.erro').forEach((e) => { e.hidden = true; });
  document.querySelectorAll('#tela-login .a-entrada.erro').forEach((e) => e.classList.remove('erro'));
  if (FOCO[nome]) $(FOCO[nome]).focus();
}

/** Chamada por app.js sempre que a tela de acesso aparece. Link do e-mail (#redefinir/<token>) abre a nova senha. */
async function authMostrar() {
  $('#a-ambiente').textContent = location.protocol === 'https:' ? `Conexão segura · ${location.host}` : 'Ambiente local · sem HTTPS';
  if (location.hash.startsWith(PREFIXO_REDEFINIR)) {
    tokenRecuperacao = decodeURIComponent(location.hash.slice(PREFIXO_REDEFINIR.length));
    // O token sai da barra de endereços (não fica no histórico nem num print)
    history.replaceState(null, '', location.pathname + location.search);
    try {
      const { valido } = await enviar('/link-valido', 'POST', { token: tokenRecuperacao });
      vista(valido ? 'nova' : 'expirado');
    } catch {
      vista('expirado');
    }
    return;
  }
  vista('login');
}

function mostrarErro(prefixo, texto, campos = []) {
  $(`#${prefixo}-erro-texto`).textContent = texto;
  $(`#${prefixo}-erro`).hidden = false;
  for (const c of campos) { c.closest('.a-entrada').classList.add('erro'); c.setAttribute('aria-invalid', 'true'); }
}
function limparErro(prefixo, campos = []) {
  $(`#${prefixo}-erro`).hidden = true;
  for (const c of campos) { c.closest('.a-entrada').classList.remove('erro'); c.removeAttribute('aria-invalid'); }
}
function carregando(botao, ligado, texto) {
  botao.disabled = ligado || botao.dataset.pronto === '0';
  botao.replaceChildren();
  if (ligado) { const s = document.createElement('span'); s.className = 'a-spin'; s.setAttribute('aria-hidden', 'true'); botao.append(s, ` ${texto}…`); } else botao.append(texto);
}
/** Liga o botão só quando a condição vale; sem isso ele fica desabilitado (mockup: "ativo quando os campos estão preenchidos") */
function ligarBotao(botao, ok) { botao.dataset.pronto = ok ? '1' : '0'; botao.disabled = !ok; }

// ---------- Navegação entre telas e mostrar/ocultar senha ----------
document.querySelectorAll('#tela-login [data-ir]').forEach((b) => b.addEventListener('click', () => {
  const destino = b.dataset.ir;
  if (destino === 'recuperar') {
    $('#recuperar-usuario').value = $('#login-usuario').value || identificadorRecuperacao;
    ligarBotao($('#btn-recuperar'), !!$('#recuperar-usuario').value.trim());
  }
  vista(destino);
}));
document.querySelectorAll('#tela-login [data-mostrar]').forEach((b) => b.addEventListener('click', () => {
  const campo = $(`#${b.dataset.mostrar}`);
  const mostrar = campo.type === 'password';
  campo.type = mostrar ? 'text' : 'password';
  b.setAttribute('aria-pressed', String(mostrar));
  b.querySelector('span').textContent = mostrar ? 'Ocultar' : 'Mostrar';
  b.querySelector('use').setAttribute('href', mostrar ? '#i-eyeoff' : '#i-eye');
}));

// ---------- 01 Login ----------
const atualizarLogin = () => ligarBotao($('#btn-entrar'), !!$('#login-usuario').value.trim() && !!$('#login-senha').value);
$('#login-usuario').addEventListener('input', atualizarLogin);
$('#login-senha').addEventListener('input', atualizarLogin);
// Preenchimento automático do navegador nem sempre dispara 'input'
setTimeout(atualizarLogin, 400);
$('#form-login').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const campos = [$('#login-usuario'), $('#login-senha')];
  limparErro('login', campos);
  carregando($('#btn-entrar'), true, 'Entrando');
  try {
    await enviar('/login', 'POST', { usuario: $('#login-usuario').value, senha: $('#login-senha').value });
    $('#login-senha').value = '';
    atualizarLogin();
    await iniciar();
  } catch (e) {
    mostrarErro('login',
      e.codigo === 'invalido'
        ? 'Usuário ou senha incorretos. Confira os dados e tente de novo. Após 5 tentativas erradas o acesso é bloqueado por 15 minutos.'
        : e.status === 429 ? 'Muitas tentativas a partir desta rede. Aguarde alguns minutos.' : 'Não foi possível entrar. Tente novamente.',
      e.codigo === 'invalido' ? campos : []);
  } finally {
    carregando($('#btn-entrar'), false, 'Entrar');
  }
});

// ---------- 04 Recuperar senha e 05 e-mail enviado ----------
$('#recuperar-usuario').addEventListener('input', () => ligarBotao($('#btn-recuperar'), !!$('#recuperar-usuario').value.trim()));

function contagem(segundos) {
  clearInterval(relogio);
  const botao = $('#btn-reenviar');
  const desenhar = () => {
    botao.disabled = segundos > 0;
    botao.textContent = segundos > 0 ? `Reenviar e-mail em ${Math.floor(segundos / 60)}:${String(segundos % 60).padStart(2, '0')}` : 'Reenviar e-mail';
  };
  desenhar();
  relogio = setInterval(() => { segundos -= 1; desenhar(); if (segundos <= 0) clearInterval(relogio); }, 1000);
}
async function pedirLink(identificador) {
  await enviar('/recuperar', 'POST', { usuario: identificador });
  identificadorRecuperacao = identificador;
  vista('enviado');
  contagem(ESPERA_REENVIO_S);
}
$('#form-recuperar').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const campo = $('#recuperar-usuario');
  limparErro('recuperar', [campo]);
  carregando($('#btn-recuperar'), true, 'Enviando');
  try {
    await pedirLink(campo.value.trim());
  } catch (e) {
    mostrarErro('recuperar', e.status === 429 ? 'Muitos pedidos. Aguarde alguns minutos e tente de novo.' : 'Tente novamente em instantes.');
  } finally {
    carregando($('#btn-recuperar'), false, 'Enviar link de recuperação');
  }
});
$('#btn-reenviar').addEventListener('click', async () => {
  contagem(ESPERA_REENVIO_S);
  await pedirLink(identificadorRecuperacao).catch(() => toast('Não foi possível reenviar agora. Tente em instantes.'));
});

// ---------- 06 Nova senha ----------
const REQS = {
  tam: (s) => s.length >= 12,
  letra: (s) => /[a-z]/i.test(s),
  num: (s) => /\d/.test(s),
};
const ROTULOS_FORCA = ['—', 'Fraca', 'Razoável', 'Boa', 'Forte'];
function marcarReq(chave, atende) {
  const li = document.querySelector(`[data-req="${chave}"]`);
  li.classList.toggle('sim', atende);
  li.querySelector('em').textContent = atende ? 'Atende' : 'Pendente';
}
function atualizarNova() {
  const s = $('#nova-senha').value;
  const ok = Object.fromEntries(Object.entries(REQS).map(([k, f]) => [k, f(s)]));
  const atendidos = Object.values(ok).filter(Boolean).length;
  const extra = s.length >= 16 || (/[a-z]/.test(s) && /[A-Z]/.test(s) && /[^A-Za-z0-9]/.test(s));
  const nivel = !s ? 0 : atendidos === 3 ? (extra ? 4 : 3) : Math.min(atendidos, 2);
  for (const [k, v] of Object.entries(ok)) marcarReq(k, v);
  const igual = !!s && s === $('#nova-confirma').value;
  marcarReq('igual', igual);
  $('#forca-barras').className = `a-barras${nivel ? ` n${nivel}` : ''}`;
  $('#forca-barras').setAttribute('aria-label', `Força da senha: ${ROTULOS_FORCA[nivel].toLowerCase()}`);
  $('#forca-rotulo').textContent = ROTULOS_FORCA[nivel];
  ligarBotao($('#btn-nova'), atendidos === 3 && igual);
}
$('#nova-senha').addEventListener('input', atualizarNova);
$('#nova-confirma').addEventListener('input', atualizarNova);
$('#form-nova').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const campos = [$('#nova-senha'), $('#nova-confirma')];
  limparErro('nova', campos);
  carregando($('#btn-nova'), true, 'Redefinindo');
  try {
    await enviar('/redefinir', 'POST', { token: tokenRecuperacao, senha: $('#nova-senha').value });
    tokenRecuperacao = null;
    campos.forEach((c) => (c.value = ''));
    atualizarNova();
    vista('sucesso');
  } catch (e) {
    if (e.codigo === 'link_invalido') { vista('expirado'); return; }
    mostrarErro('nova', e.codigo === 'senha_fraca' ? 'A senha precisa ter 12 caracteres ou mais, com letras e números.' : 'Tente novamente em instantes.', campos);
  } finally {
    carregando($('#btn-nova'), false, 'Redefinir senha');
  }
});
