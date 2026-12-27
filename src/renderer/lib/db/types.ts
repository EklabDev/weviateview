export type ProviderId =
  | 'weaviate'
  | 'qdrant'
  | 'chroma'
  | 'pinecone'
  | 'typesense'
  | 'opensearch'
  | 'lancedb'
  | 'neo4j'
  | 'dgraph'
  | 'arcadedb'
  | 'arangodb';

export type ConnectionField = 'apiKey' | 'username' | 'password' | 'database' | 'tenant';

export interface Connection {
  id: string;
  name: string;
  provider: ProviderId;
  /** A folder for databases that run inside the app. */
  url: string;
  apiKey?: string;
  username?: string;
  password?: string;
  database?: string;
  tenant?: string;
}

export interface PropertyInfo {
  name: string;
  /**
   * text, int, number, boolean, date, blob or json, with an optional [] suffix.
   * Other values are shown as text.
   */
  dataType: string[];
  description?: string;
  /** Shown, but not offered in the create and edit forms. */
  readOnly?: boolean;
  /** false if the database cannot sort by this field, though it can by others. */
  sortable?: boolean;
}

export type CollectionKind = 'collection' | 'node' | 'edge' | 'document';

export interface CollectionInfo {
  name: string;
  /** Unique within a connection. A graph can have a label and an edge type of the same name. */
  key: string;
  kind: CollectionKind;
  description?: string;
  /** null when the database could not report it. */
  count: number | null;
  properties: PropertyInfo[];
  /** Fields only needed when creating an object, such as its ID and vector. */
  createFields?: PropertyInfo[];
  /** Objects may carry fields that are not listed in `properties`. */
  openSchema?: boolean;
  canCreate?: boolean;
  /** Relationships can point at these objects, so show them. */
  linked?: boolean;
  /** Replaces the usual warning shown before deleting the collection. */
  deleteNote?: string;
}

/** `_additional` holds metadata, so it cannot collide with the object's own fields. */
export type Row = Record<string, unknown> & {
  _additional: { id: string; score?: number; distance?: number };
};

export interface SortConfig {
  property: string;
  order: 'asc' | 'desc';
}

export interface PageRequest {
  limit: number;
  /** The `next` value of the previous page; omit for the first page. */
  cursor?: unknown;
  sort?: SortConfig;
}

export interface Page {
  rows: Row[];
  /** null when there are no more pages. */
  next: unknown | null;
}

export interface SearchMode {
  id: string;
  label: string;
  placeholder: string;
  /** Whether the search can be restricted to chosen properties. */
  usesProperties?: boolean;
}

export interface SearchRequest {
  mode: string;
  query: string;
  limit: number;
  properties?: string[];
}

export interface NewCollection {
  name: string;
  description?: string;
  properties: PropertyInfo[];
  vectorSize?: number;
  distance?: string;
  kind?: CollectionKind;
}

export interface Neighbor {
  edge: string;
  direction: 'in' | 'out';
  id: string;
  type: string;
  properties: Record<string, unknown>;
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  category: 'Vector' | 'Search' | 'Graph' | 'Multi-model' | 'Multimodal';
  defaultUrl: string;
  /** The database is a folder on this computer rather than a server. */
  isFolder?: boolean;
  /** Deleting a node leaves relationships that point to it in place. */
  keepsDanglingLinks?: boolean;
  fields: ConnectionField[];
  /** Fields that must be filled in before connecting. */
  required?: ConnectionField[];
  searchModes: SearchMode[];
  queryLanguages: { id: string; label: string; example: string }[];
  sortable: boolean;
  /** What the create-collection form asks for; omit if collections cannot be created. */
  createCollection?: {
    /** Types offered for new properties; omit if the database has no declared properties. */
    propertyTypes?: string[];
    vector?: { size: 'required' | 'optional' | 'none'; distances: string[] };
    kinds?: CollectionKind[];
  };
}

export interface DatabaseClient {
  listCollections(): Promise<CollectionInfo[]>;
  getPage(collection: CollectionInfo, request: PageRequest): Promise<Page>;
  getObject(collection: CollectionInfo, id: string): Promise<Record<string, unknown> | null>;
  createObject(collection: CollectionInfo, object: Record<string, unknown>): Promise<void>;
  /** Applies only the given fields and leaves the others as they are. */
  updateObject(collection: CollectionInfo, id: string, changes: Record<string, unknown>): Promise<void>;
  deleteObjects(collection: CollectionInfo, ids: string[]): Promise<void>;
  createCollection?(collection: NewCollection): Promise<void>;
  deleteCollection(collection: CollectionInfo): Promise<void>;
  search(collection: CollectionInfo, request: SearchRequest): Promise<Row[]>;
  runQuery?(language: string, query: string): Promise<Record<string, unknown>[]>;
  getNeighbors?(id: string): Promise<Neighbor[]>;
}

export interface Provider {
  info: ProviderInfo;
  connect(connection: Connection): DatabaseClient;
}
