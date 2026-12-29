# WeviateView

A desktop app, built with [Tauri](https://tauri.app), to explore and edit data in vector, search, graph, multi-model and multimodal databases. It began as a port of the [wvsee](https://github.com/rjalexa/wvsee) Next.js project for Weaviate.

## Supported databases

| Database | Type | Search | Query tab | Sort |
| --- | --- | --- | --- | --- |
| Weaviate | Vector | BM25, semantic, hybrid, nearest | GraphQL | Yes |
| Qdrant | Vector | Nearest, payload text | – | – |
| Chroma (v2 API) | Vector | Nearest, document text | – | – |
| Pinecone (serverless) | Vector | Nearest | – | – |
| Typesense | Search | Full text, nearest | – | Yes |
| OpenSearch | Search | Full text, nearest | SQL (read-only) | Yes |
| LanceDB (local folder) | Multimodal | Nearest, text | – | – |
| Neo4j 5.19+ | Graph | Text in properties | Cypher | Yes |
| Dgraph | Graph | Words in indexed text | DQL (read-only) | Yes |
| ArcadeDB | Multi-model | Text in properties | SQL, Cypher, Gremlin | Yes |
| ArangoDB | Multi-model | Text in properties | AQL | Yes |

You can create collections in all of them except Neo4j, where labels appear when you create nodes.

"Nearest" takes a vector or the ID of an existing object. Only Weaviate can search by meaning from text, and only if the collection has a vectorizer.

## Features

- Save several connections and switch between them
- Browse, create, edit and delete objects
- See a node's relationships when you open it (Neo4j, Dgraph, ArcadeDB, ArangoDB)
- See images stored in Weaviate, LanceDB and OpenSearch
- Edits send only the fields you changed

Things to know:

- **The Query tab runs statements immediately**, including Cypher, SQL, Gremlin and AQL that delete data.
- Where a database has no fixed schema, fields and types are worked out from a sample of objects. Rare fields may not get a column.
- Some types are read-only in the form because they would not survive being edited as text, such as dates in Neo4j, ArcadeDB and OpenSearch.
- Changing an object's text does not recompute its vector, except in a Weaviate collection with a vectorizer.
- ArangoDB and Dgraph keep relationships that point to an object you delete.
- **LanceDB**: enter the folder that holds the `.lance` tables. Lists, dates and images can be set when you create a row, but not edited. LanceDB Cloud and object storage such as S3 are not supported.
- **Pinecone**: each namespace is listed separately. Deleting one removes its records; delete it again once it is empty to delete the index. New indexes are created in AWS `us-east-1`. Pinecone can take a few seconds to show a change, so refresh if one seems missing.
- **Dgraph**: only nodes that have a type are listed. Incoming relationships appear only where the schema declares `@reverse`.
- **OpenSearch**: servers with a self-signed certificate are rejected.

## Development

You need Node.js 20 or later, Rust 1.95 or later with [Tauri's system dependencies](https://tauri.app/start/prerequisites/), and `protoc` (on macOS, `brew install protobuf`).

- `npm install`
- `npm run dev`: run the app
- `npm run build`: build an installer in `src-tauri/target/release/bundle/`

The first release build can take 15 minutes, and the app is about 220 MB. Nearly all of both comes from LanceDB. Build on the platform you are targeting.

On macOS, the app is built for the architecture of your default Rust toolchain. If `rustup show` says `x86_64` on an Apple Silicon Mac, the app will run under Rosetta. To build natively:

```bash
RUSTUP_TOOLCHAIN=stable-aarch64-apple-darwin npm run build
```

Checks:

- `npm run typecheck`
- `npm test`: unit tests
- `npm run test:integration`: runs every adapter against real databases in Docker, and LanceDB through the app's own Rust code. Stop the databases with `docker compose -f docker-compose.test.yml down`.
- `cd src-tauri && cargo test`

### Releasing

The Mac apps (Apple Silicon and Intel) are built, signed and notarized on a Mac. GitHub Actions builds the Linux installers, only when started by hand.

1. Set the new version in `package.json` (`npm version <version> --no-git-tag-version`) and `src-tauri/Cargo.toml`, commit and push.
2. Run EKLab's `release-tauri.sh weviateview` on a Mac that has the Developer ID certificate. It makes the tag, such as `v1.2.0`, and the GitHub release.
3. Add the Linux installers: `gh workflow run release.yml --ref v1.2.0`. The workflow file must also be on the `main` branch for this to work.

There is no Windows installer; to use the app there, build it from source.

### Structure

```
src/renderer/             React interface
  lib/db/types.ts         The interface every database adapter implements
  lib/db/<database>.ts    One adapter per database
  lib/http.ts             Sends requests through Rust, which avoids CORS limits
  lib/settings.ts         Saved connections
src-tauri/                Tauri shell
  src/http.rs             Sends HTTP requests for the interface
  src/lance.rs            LanceDB, which runs inside the app
  src/settings.rs         Stores settings
```

### Adding a database

If it has an HTTP API, write an adapter in `src/renderer/lib/db/` that implements `Provider`, add its ID to `ProviderId`, register it in `index.ts` and add it to `tests/integration.test.ts`. The interface adapts to what the adapter declares. A database without an HTTP API also needs Rust code; see `lance.rs`.

## Where settings are stored

Connections, **including API keys and passwords, are stored unencrypted** in `settings.json` in the app's config folder (`~/Library/Application Support/com.weviateview.desktop` on macOS). Only your user account can read the file.

On first start, the app picks up the Weaviate connection saved by its earlier Electron version, if there is one.

## Data safety

**Use at your own risk.** This tool can change and delete data, and bugs are possible. Back up your data first.

## License

MIT License

Copyright (c) 2024

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
