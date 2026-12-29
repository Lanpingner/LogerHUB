# Test fixtures

`GeoIP2-City-Test.mmdb` is MaxMind's public test database, from
https://github.com/maxmind/MaxMind-DB/tree/main/test-data. Copyright (c) 2013–2026 MaxMind, Inc.,
licensed under the Apache License 2.0 or the MIT License, at your option. It holds a few made-up
records (e.g. `81.2.69.142` → London, GB) and is used by the gateway's location tests and by
`verify.mjs` through `GEOIP=file:`. It is not a real location database.
