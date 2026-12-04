# wPEP-Kaltreserve 2-von-3 (Ablauf)

Werkzeuge: `scripts/pep/cold-keys.ts` (Schlüssel offline erzeugen), `deploy/pep/cold-reserve.py` (auf dem VPS neben
`pepecoind`, öffentliche Daten in `/etc/wpep-cold.json`). Geprobt am 04.12.2026 im Regtest (Beleg unten).

## Einmalig: Schlüssel und Adresse (Stufe 5, nur mit Marlon)
1. Auf dem PC in ein RAM-/Wechsel-Verzeichnis: `npx ts-node --transpile-only scripts/pep/cold-keys.ts --network main --out <DIR>`
   → `cold-key-1..3.wif` (Klartext!) + `cold-pubkeys.json` (öffentlich).
2. Schlüssel sofort verteilen und die Datei danach löschen:
   - Schlüssel 1: PC `_privat\wpep\cold-key-1.dpapi` (DPAPI),
   - Schlüssel 2: Marlon (Tresor-Eintrag «wPEP Kaltschlüssel 2» und/oder Papier, offline),
   - Schlüssel 3: macair (`~/.wpep/cold-key-3.wif`, chmod 600).
   Nie zwei Schlüssel am selben Ort, nie auf dem VPS ablegen.
3. VPS: `python3 /opt/wpep-ops/cold-reserve.py setup --pubkeys HEX1,HEX2,HEX3`
   → `createmultisig 2`, Adresse (Mainnet beginnt mit «9»/«A»), `importaddress … "reserve-cold" false` (watch-only).
   Die Adresse ist öffentlich (Reserve-Nachweis); der Relayer zählt kalt = `listunspent` dieser Adresse.

## Laufend
- **Sweep hot → kalt** (ein Schlüssel genügt, Hot-Wallet): `cold-reserve.py sweep --amount <PEP>`; pep-health warnt,
  wenn der Hot-Anteil über 20 % der Reserve liegt.
- **Nachfüllen kalt → hot** (zwei Unterschriften):
  1. VPS: `cold-reserve.py refill-create --amount <PEP> --out /root/refill.json --tag <datum>` (Ziel: neue Hot-Adresse
     mit Label `reserve-refill-…`, die der Relayer nie als Einzahlung wertet; Rest zurück an kalt; Gebühr `PEP_FEE`).
  2. Unterschrift 1 und 2 je mit einem anderen Schlüssel: `cold-reserve.py refill-sign --in /root/refill.json
     --wif-file <KEY>` (Schlüssel nur für diesen Aufruf hinkopieren und danach löschen) oder offline mit `pepecoin-tx`
     (`sign=ALL`, `load=prevtxs`, `load=privatekeys`) auf dem macair.
  3. `cold-reserve.py refill-send --in /root/refill.json`. Mit nur einer Unterschrift verweigert das Skript.
- `cold-reserve.py balance` zeigt hot / kalt / Reserve.

## Probe Regtest 04.12.2026 (Instanz `/opt/pepecoin/regtest-c`, danach gelöscht)
- Multisig `2Mz1Pfn98gRc3GYqvz5CXdAS2QX4L6NAxYC` (watch-only true), Schlüssel aus `cold-keys.ts --network regtest`.
- Sweep 1000 PEP: `82a1f316e71b5f43fe2adc1904c9484b8a13bf590c5b13bea02babf88a582a7e` → kalt 1000.
- Nachfüllen 400 PEP mit Schlüssel 1 + 3: `0db2fd133b6792cf850fba43ef2294cf1ea99312c12ba92927ce167658f960ff`
  (mit 1 Unterschrift: «not complete (1 of 2 signatures)») → kalt 599,9.
- Nachfüllen 250 PEP mit Schlüssel 2 + 3: `6f5c11816a6408c278f132257366899b1daefe1cc83c5d6a96618954b58c2d2d`
  (gleicher Schlüssel zweimal: «this key added no signature») → kalt 349,8, Hot-Label `reserve-refill-probe2`.
