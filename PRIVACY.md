# Privacy Policy for WattCheck

**Effective date:** December 12, 2026

WattCheck is a local-first open-source desktop application. Your privacy is simple: **WattCheck does not collect, transmit, or sell any personal data.**

## What Data WattCheck Stores
- Registered Shelly plug metadata (device ID, friendly name, model, firmware, MAC address, and last known local IP/hostname).
- Appliance names, categories, notes, and energy measurement history.
- Your configured electricity rate (`$/kWh`), optional demand charge (`$/kW`), and backup power settings.

All of this data is stored **strictly locally** on your own computer in your operating system's application data folder (or in `data.json` when running from source).

## Network Activity
WattCheck communicates **only on your local network (LAN)** to:
- Discover compatible Shelly Gen2+ smart plugs via mDNS (`_shelly._tcp.local`).
- Read local power and energy status from your plugs via their local HTTP/RPC API.

WattCheck has **no cloud backend**, **no user accounts**, **no analytics or telemetry**, **no crash reporting**, and **no advertising**.

## Third-Party Services
WattCheck does not share data with any third parties.

## Your Control & Data Deletion
You can delete any appliance, run, or registered plug directly inside the app, or remove all saved data at any time by deleting the local WattCheck data folder (`data.json`).

## Contact
If you have questions about this privacy policy, please open an issue at [https://github.com/kbs-cloud/wattcheck/issues](https://github.com/kbs-cloud/wattcheck/issues).
