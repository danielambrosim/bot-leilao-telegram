#!/usr/bin/env bash
# Acorda o serviço do Render (plano grátis dorme após 15 min) dentro da janela configurada.
# Uso: acordar.sh [HORA_BRASILIA]   (a hora do argumento existe só para testes)
# Variáveis: SBL_URL (obrigatória), ACORDAR_HORAS no formato "8-19" (padrão), FORCAR=1 ignora a janela.
set -euo pipefail

: "${SBL_URL:?SBL_URL não configurada (secret do repositório)}"
JANELA="${ACORDAR_HORAS:-8-19}"
[[ "$JANELA" =~ ^([0-9]{1,2})-([0-9]{1,2})$ ]] || { echo "ACORDAR_HORAS inválida: use INICIO-FIM, ex.: 8-19"; exit 1; }
INICIO=$((10#${BASH_REMATCH[1]}))
FIM=$((10#${BASH_REMATCH[2]}))
(( INICIO < FIM && FIM <= 24 )) || { echo "ACORDAR_HORAS inválida: INICIO precisa ser menor que FIM (máx. 24)"; exit 1; }

HORA=$((10#${1:-$(TZ=America/Sao_Paulo date +%H)}))

if [[ "${FORCAR:-0}" != "1" ]] && (( HORA < INICIO || HORA >= FIM )); then
  echo "Fora da janela ${INICIO}h-${FIM}h (agora ${HORA}h em Brasília). Nada a fazer."
  exit 0
fi

curl -fsS --retry 6 --retry-delay 15 --retry-all-errors --max-time 30 "${SBL_URL%/}/healthz"
echo
