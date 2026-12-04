# wPEP-Brücke: Betriebshandbuch

Stand 04.12.2026. Verwahrte Brücke (G10): Block Zero hält das PEP, 1 wPEP = 1 PEP Reserve. Alles läuft auf dem
mailcow-VPS `root@217.160.46.61`; Ops-Skripte liegen dort in `/opt/wpep-ops/` (Quelle: `deploy/pep/`).

## Dienste und Timer (VPS)
| Einheit | Zweck | Ort |
|---|---|---|
| `pepecoind.service` | Pepecoin Core v1.1.0, Datadir `/opt/pepecoin/data`, RPC 127.0.0.1:33873, Hot-Wallet | dauerhaft |
| `wpep-relayer.service` | Relayer + API 127.0.0.1:3020 (`/api/pep/*`) | siehe `pep-relayer/`, Fork A |
| `pep-health.timer` | alle 5 min `pep-health.py` → `/var/lib/pep-health/status.json`, `events.jsonl` | Timer |
| `pep-backup.timer` | täglich 02:40 UTC `pep-backup.sh` → `/var/backups/wpep/pepbackup-*.age` (14 Stück) | Timer |

Timer sind keine Dauerprozesse; Stand: `systemctl list-timers 'pep-*'`. pep-health schickt nichts per Telegram
(Regel TELEGRAM_NUR_ANTWORTEN), Jarvis liest `status.json`. Test offline: `python deploy/pep/test-pep-health.py`
(17 Fälle), Probe live: `python3 /opt/wpep-ops/pep-health.py --dry-run`. Schwellen in `/etc/pep-health.env`.

## Wallet-Verschlüsselung (erledigt 04.12.2026 19:48 UTC)
- `encrypt-wallet.sh` hat die Mainnet-Knoten-Wallet verschlüsselt (Wallet war leer, txcount 0). Neuer HD-Seed
  `b7c82099…`; Sicherung `wallet-post-encrypt-20261204-194736.dat` im Knoten-Backupordner, die unverschlüsselte
  Vor-Kopie wurde mit `shred` entfernt.
- Passphrase an drei Orten, nie im Klartext in Git/Log: PC `_privat\wpep\wallet-passphrase.dpapi`, VPS
  `/etc/wpep-relayer.env` (`PEP_WALLET_PASSPHRASE`, chmod 600), Tresor-Eingang «wPEP Hot-Wallet Passphrase» (wird
  beim nächsten Tresor-Entsperren eingemischt). Abgleich: `python scripts/pep/wallet-passphrase.py pruefen`.
- Der Relayer entsperrt nur kurz (`walletpassphrase pw 10`) für Auszahlung/`keypoolrefill`, danach `walletlock`.
  pep-health warnt, wenn die Wallet länger als 120 s entsperrt bleibt, und meldet crit, wenn sie im live-Modus
  unverschlüsselt ist.
- Pepecoin v1.1.0 schreibt `backupwallet` immer in `<datadir>/backups/`, egal welcher Pfad übergeben wird.

## Backups und Wiederherstellung
- VPS täglich: `backupwallet` + `sqlite3 .backup` der Relayer-DB → tar.gz → Tresor-Eingangs-Eintrag (JSON) →
  `age -R /etc/wpep-backup.recipient` (Tresor-Eingangsschlüssel `age1mnen9…flpztw`). Arbeitskopie nur in `/dev/shm`.
- PC: `<jarvis-venv>\python.exe scripts\pep\backup-pull.py` holt das neueste Backup nach `_privat\wpep\backups\`
  (14 Stück), entschlüsselt es zur Probe im Speicher (Prüfsummen, `wpep/wallet.dat`, Wallet verschlüsselt) und legt es
  bei geänderter Wallet oder nach 7 Tagen in `tresor/eingang/` (älteres pepbackup dort wird ersetzt) und pusht.
  Beim nächsten Tresor-Entsperren wird es als Eintrag «wPEP Backup (neuester)» übernommen.
- Wiederherstellen: Eintrag öffnen (`tresor.py get "wPEP Backup (neuester)" --reveal`, nur mit Marlons Ja) oder die
  .age-Datei mit dem Eingangsschlüssel entschlüsseln; Feld `tar_gz_b64` base64-dekodieren, `tar xzf`; Knoten stoppen,
  `wallet.dat` nach `/opt/pepecoin/data/` (Besitzer `pepecoin`, chmod 600), starten, Passphrase aus Eintrag
  «wPEP Hot-Wallet Passphrase»; DB nach `/opt/wpep-relayer/data/wpep-bridge.db`, dann Relayer **im Halt** starten:
  `PEP_START_HALTED=true` in `/etc/wpep-relayer.env`, `systemctl start wpep-relayer`. Die DB kann bis 24 h älter sein
  als Wallet und Kette. Abgleich vor dem Freigeben: Cursor holen die Ereignisse selbst nach (BSC ab DB-Cursor, PEP per
  `listsinceblock`); jede Auszahlung prüft vor dem Senden die Wallet nach `wpep-unwrap-<id>` (keine Doppelzahlung);
  `/api/pep/status` (counts/alerts) und `/api/pep/reserve` gegen Explorer prüfen. Dann `PEP_START_HALTED` entfernen,
  `node dist/index.js unhalt "Restore geprüft"`, Dienst neu starten.
  HD-Wallet: auch ein älteres Backup nach der Verschlüsselung enthält alle späteren Einzahladressen (gleicher Seed),
  die DB-Zuordnung EVM ↔ Adresse steht aber nur im DB-Backup bzw. im Label `wpep-dep-<evm>` der Adresse.

## Auszahlungen: held / needs_review
- `held`: über Einzel-/Tagesgrenze oder 3 Fehlversuche ohne Wallet-Tx (z.B. «Transaction too large», weil die
  Hot-Wallet aus vielen kleinen Einzahlungen besteht). Prüfen, Ursache beheben, dann
  `cd /opt/wpep-relayer && node dist/index.js release <id> "<Notiz>"` (Prüfspur). Tagesgrenze-Fälle nach Ablauf des
  24-h-Fensters freigeben.
- `needs_review`: Absturz zwischen `paying` und txid ohne Wallet-Eintrag. Erst Wallet/Explorer prüfen, ob doch
  gezahlt wurde; `release` ist sicher, weil vor dem Senden nochmals nach dem Kommentar gesucht wird.
- UTXO-Konsolidierung: der regelmässige Sweep hot → kalt (`cold-reserve.py sweep`) fasst die vielen kleinen
  Einzahlungs-UTXOs zusammen; Nachfüllen aus kalt bringt wenige grosse UTXOs zurück. Darum bleiben grosse
  Auszahlungen klein genug für eine Transaktion.

## Kaltreserve 2-von-3
Ablauf, Befehle und Regtest-Beleg: `deploy/pep/cold-reserve.md`. Mainnet-Kaltschlüssel sind noch NICHT erzeugt
(Stufe 5: Schlüssel 2 gehört zu Marlon). Regel: Hot ≤ 20 % der Reserve, Überschuss per Sweep nach kalt, Nachfüllen
nur mit zwei Unterschriften an verschiedenen Orten.

## Rollen BSC
Heute (Übergang): Admin + Fee-Manager + Gebühren-Empfänger = Marlons MetaMask `0x0509…1117`, Pauser = Guardian
`0x243f…8196`, Claim-Signer `0x13d6…cb12`. Ziel: Admin = Timelock 48 h (Proposer/Executor = Safe 2-von-3), Safe direkt
Fee-Manager + Pauser + Gebühren-Empfänger. `scripts/pep/handover.ts` druckt die 15 Transaktionen für MetaMask
(schickt auf Mainnet nie selbst), prüft Timelock-Verzögerung ≥ 48 h und Safe als Proposer; `verifyHandover` prüft den
Endzustand. Test: `npx hardhat --config hardhat.pep.config.ts test` (Datei `test/pep/handover.test.ts`).

## Notfall
1. **Pausieren** (sofort, ohne Timelock): Guardian oder Safe ruft `pause()` auf `PepWrapClaim` (stoppt Prägen), bei
   Bedarf `PepBridge` (stoppt Unwraps) und `WPEP` (stoppt alle Transfers). Der Relayer hält sich bei
   `reorg_after_voucher` selbst an (`halted`: keine Gutscheine, keine Auszahlungen) und pausiert `PepWrapClaim` nur,
   wenn ihm ein Pauser-Schlüssel gegeben ist; sonst meldet er `pause_needed` (pep-health crit) und ein Mensch pausiert.
2. **Hot-Wallet sperren**: `python3 /opt/wpep-ops/peprpc.py walletlock`; Relayer stoppen: `systemctl stop wpep-relayer`.
3. **`halted` zurücksetzen nur nach Prüfung**: betroffene Einzahlung(en) mit `gettransaction`/Explorer prüfen, ob der
   Gutschein schon eingelöst wurde (`claimed(wrapId)` on-chain) und ob die Reserve die Menge deckt
   (`/api/pep/reserve`, pep-health `reserve:backed`). Fehlbetrag zuerst ausgleichen (Geld: nur mit Marlons Ja), dann
   halted im Relayer zurücksetzen und Entpausieren (Admin bzw. später Timelock 48 h).
4. Entpausieren auf BSC geht nur über den Admin (heute Marlons MetaMask, später Timelock).

## Go-live-Checkliste Stufe 5 (jeder Punkt mit Marlons Ja, wo Geld/Mainnet)
- [ ] pep-health `overall: ok` über 24 h im Vorschaumodus, Backup-Timer gelaufen und abgeholt.
- [ ] Kaltschlüssel erzeugt und verteilt (3 Orte), `cold-reserve.py setup`, Kaltadresse öffentlich auf der Seite.
- [ ] Safe 2-von-3 angelegt, Timelock 48 h deployt (Gas), Handover-Transaktionen aus MetaMask gesendet, `verifyHandover`.
- [ ] Pauser-Schlüssel für den Relayer (eigene Adresse, wenig BNB) per Admin als PAUSER auf PepWrapClaim.
- [ ] Grenzen: `maxClaimAmount` 10 000 PEP, `dailyMintCap` 50 000 PEP (Vertrag) und Relayer-Auszahlgrenzen gesetzt.
- [ ] Relayer auf `live` (Einzahlungen + Auszahlungen an), Probe mit kleinem Betrag hin und zurück.
- [ ] Reserve-Nachweis auf bridge.bloz.org/pep zeigt hot + kalt ≥ wPEP-Menge.
