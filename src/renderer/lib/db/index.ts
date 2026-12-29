import { arangodb } from './arangodb';
import { arcadedb } from './arcadedb';
import { chroma } from './chroma';
import { dgraph } from './dgraph';
import { lancedb } from './lancedb';
import { neo4j } from './neo4j';
import { opensearch } from './opensearch';
import { pinecone } from './pinecone';
import { qdrant } from './qdrant';
import type { Connection, DatabaseClient, Provider, ProviderId } from './types';
import { typesense } from './typesense';
import { weaviate } from './weaviate';

export * from './types';

export const providers: Record<ProviderId, Provider> = {
  weaviate,
  qdrant,
  chroma,
  pinecone,
  typesense,
  opensearch,
  lancedb,
  neo4j,
  dgraph,
  arcadedb,
  arangodb,
};

export function connect(connection: Connection): DatabaseClient {
  const provider = providers[connection.provider];
  if (!provider) throw new Error(`Unknown database type: ${connection.provider}`);
  return provider.connect(connection);
}
