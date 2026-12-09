#!/usr/bin/env bash
# firewall_puertos.sh · Unidad 3 (ejecutar como root)
# Restringe los puertos ADMINISTRATIVOS del equipo a orígenes autorizados.
# Docker publica puertos saltándose ufw, por eso las reglas van en la cadena DOCKER-USER,
# filtrando por el puerto ORIGINAL del host (conntrack --ctorigdstport). Solo afecta a los puertos
# de esta lista: no toca los servicios de los demás usuarios del VPS.
#
#   80/443  (Caddy: API REST, Swagger, GraphQL por HTTPS) -> público
#   40635   (GraphQL directo, Unidad 2)                   -> público (opcional: cerrar y usar /graphql por HTTPS)
#   40631 PostgreSQL · 40632 pgAdmin · 40633 MongoDB · 40634 Mongo Express -> SOLO IPs autorizadas
#   40636   API sin TLS                                    -> solo 127.0.0.1 (ya se publica así en Compose)
#
# Uso:
#   sudo ALLOWED="201.141.10.20 187.190.5.0/24" ./scripts/firewall_puertos.sh aplicar
#   sudo ./scripts/firewall_puertos.sh ver
#   sudo ./scripts/firewall_puertos.sh quitar
set -euo pipefail

PORTS="${PORTS:-40631,40632,40633,40634}"
ALLOWED="${ALLOWED:-}"
TAG="u240628-admin"

ver() { iptables -S DOCKER-USER | grep -- "$TAG" || echo "(sin reglas $TAG)"; }

quitar() {
  while read -r rule; do
    [ -n "$rule" ] && eval "iptables ${rule/#-A /-D }"
  done < <(iptables -S DOCKER-USER | grep -- "$TAG" || true)
  echo "Reglas $TAG eliminadas"
}

aplicar() {
  [ -z "$ALLOWED" ] && { echo "Define ALLOWED con las IPs o redes autorizadas (la tuya, la de la escuela)"; exit 1; }
  quitar >/dev/null
  # 1) Respuestas de conexiones ya establecidas
  #    (las respuestas comparten el puerto original de la conexión, así que deben pasar antes del DROP)
  iptables -I DOCKER-USER 1 -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment "$TAG established" -j RETURN
  # 2) Orígenes autorizados
  for src in $ALLOWED; do
    for p in ${PORTS//,/ }; do
      iptables -I DOCKER-USER 2 -p tcp -s "$src" -m conntrack --ctorigdstport "$p" -m comment --comment "$TAG allow $src:$p" -j RETURN
    done
  done
  # 3) Todo lo demás hacia esos puertos se descarta
  for p in ${PORTS//,/ }; do
    iptables -A DOCKER-USER -p tcp -m conntrack --ctorigdstport "$p" -m comment --comment "$TAG drop $p" -j DROP
  done
  # Docker requiere que DOCKER-USER termine en RETURN
  iptables -C DOCKER-USER -j RETURN 2>/dev/null && { iptables -D DOCKER-USER -j RETURN; iptables -A DOCKER-USER -j RETURN; } || true
  echo "Reglas aplicadas para puertos $PORTS; autorizados: $ALLOWED"
  ver
  echo
  echo "Para que sobrevivan al reinicio: apt install -y iptables-persistent && iptables-save > /etc/iptables/rules.v4"
}

case "${1:-ver}" in
  aplicar) aplicar ;;
  quitar) quitar ;;
  *) ver ;;
esac
