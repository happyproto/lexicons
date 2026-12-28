# Vendored lexicons

`vendor/lexicons/` holds the upstream `software.release.*` lexicons, copied verbatim from https://release.software. They are deployed to HappyView so the registry can index those records. HappyProto must not publish them, because it doesn't own the `software.release` authority, so api.happyproto.at's Lexicon Publishing rules have to leave them out.

`org.atgrp.authParticipate` is the Atmosphere Groups permission set, copied verbatim from its published record (`at://did:plc:4pt2cnpyvfgn5b7uxwn2shwv/com.atproto.lexicon.schema/org.atgrp.authParticipate`, CID `bafyreib3vrkbu6k5dy4u4bmqq4e4xxmwdt24vy2fw47msti4cfp7gydcry`). It's deployed so HappyView can expand `include:org.atgrp.authParticipate` when it checks a session's scopes. HappyProto doesn't own `org.atgrp` either, so it must not be published.

`software.release.status` is no longer published by the authority. The copy here is the last one it published, kept because the registry still indexes and writes statuses.
