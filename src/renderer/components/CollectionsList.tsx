import type { CollectionInfo, DatabaseClient, ProviderInfo } from '../lib/db';
import { useState } from 'react';
import { DeleteModal } from './DeleteModal';
import { CreateCollectionModal } from './CreateCollectionModal';

type SortMethod = 'name' | 'count';
type SortDirection = 'asc' | 'desc';

interface CollectionsListProps {
  client: DatabaseClient;
  info: ProviderInfo;
  collections: CollectionInfo[];
  onDeleteSuccess: () => Promise<void>;
  onCollectionClick: (collection: CollectionInfo) => void;
}

const KIND_LABELS = { collection: '', document: 'document', node: 'node', edge: 'relationship' };

function deleteWarning({ kind, linked }: CollectionInfo, info: ProviderInfo): string | undefined {
  if (kind === 'edge') return 'Every relationship of this type is deleted. The nodes stay.';
  if (linked && info.keepsDanglingLinks) {
    return 'Relationships that point to these objects are not deleted, and will lead nowhere.';
  }
  if (kind === 'node') {
    return 'Every node of this type is deleted, including nodes that also have other labels, along with all relationships attached to them.';
  }
  return undefined;
}

export function CollectionsList({
  client,
  info,
  collections,
  onDeleteSuccess,
  onCollectionClick,
}: CollectionsListProps) {
  const [sortMethod, setSortMethod] = useState<SortMethod>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [selectedCollection, setSelectedCollection] = useState<CollectionInfo | null>(null);

  const formatNumber = (num: number): string => {
    return num.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  };

  const toggleSort = (method: SortMethod) => {
    if (method === sortMethod) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortMethod(method);
      setSortDirection('asc');
    }
  };

  const handleDeleteClick = (collection: CollectionInfo) => {
    setSelectedCollection(collection);
    setDeleteModalOpen(true);
  };

  const handleDeleteConfirm = async () => {
    if (!selectedCollection) return;

    try {
      await client.deleteCollection(selectedCollection);
      setDeleteModalOpen(false);
      await onDeleteSuccess();
    } catch (error) {
      console.error('Error deleting collection:', error);
      alert(error instanceof Error ? error.message : 'Failed to delete collection');
    }
  };

  const sortedCollections = [...collections].sort((a, b) => {
    const multiplier = sortDirection === 'asc' ? 1 : -1;
    if (sortMethod === 'name') {
      return multiplier * a.name.localeCompare(b.name);
    } else {
      return multiplier * ((b.count ?? 0) - (a.count ?? 0));
    }
  });

  const handleRefresh = async () => {
    await onDeleteSuccess();
  };

  return (
    <div className="space-y-4 text-gray-900">
      <div className="flex justify-between items-center">
        <div className="flex gap-2">
        <button
          onClick={() => toggleSort('name')}
          className={`px-4 py-2 text-sm font-medium border rounded-l-lg ${
            sortMethod === 'name'
              ? 'bg-blue-600 text-white border-blue-600'
              : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-100'
          }`}
        >
          Name{' '}
          {sortMethod === 'name' && (
            <span>{sortDirection === 'asc' ? '↓' : '↑'}</span>
          )}
        </button>
        <button
          onClick={() => toggleSort('count')}
          className={`px-4 py-2 text-sm font-medium border-t border-b border-r rounded-r-lg ${
            sortMethod === 'count'
              ? 'bg-blue-600 text-white border-blue-600'
              : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-100'
          }`}
        >
          Objects{' '}
          {sortMethod === 'count' && (
            <span>{sortDirection === 'asc' ? '↓' : '↑'}</span>
          )}
        </button>
        </div>
        <div className="flex gap-2">
          <button
            onClick={handleRefresh}
            className="px-4 py-2 bg-gray-200 text-gray-700 rounded-md hover:bg-gray-300 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-gray-500 flex items-center gap-2"
            title="Refresh collections list"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
              />
            </svg>
            Refresh
          </button>
          {info.createCollection && (
            <button
              onClick={() => setCreateModalOpen(true)}
              className="px-4 py-2 bg-green-600 text-white rounded-md hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-green-500"
            >
              + Create Collection
            </button>
          )}
        </div>
      </div>

      <div className="grid gap-4">
        {sortedCollections.map((collection) => (
          <div
            key={collection.key}
            className="border border-gray-200 rounded-lg p-4 hover:shadow-md transition-shadow"
          >
            <div className="flex justify-between items-start mb-2">
              <div className="flex-1">
                <h3
                  className="text-lg font-semibold text-blue-600 hover:text-blue-800 cursor-pointer"
                  onClick={() => onCollectionClick(collection)}
                >
                  {collection.name}
                  {KIND_LABELS[collection.kind] && (
                    <span
                      className={`ml-2 px-2 py-0.5 text-xs font-normal rounded ${
                        collection.kind === 'edge' ? 'bg-purple-100 text-purple-700' : 'bg-blue-50 text-blue-700'
                      }`}
                    >
                      {KIND_LABELS[collection.kind]}
                    </span>
                  )}
                </h3>
                {collection.description && (
                  <p className="text-sm text-gray-600 mt-1">{collection.description}</p>
                )}
                <p className="text-sm text-gray-700 mt-1">
                  {collection.count === null
                    ? 'Count unavailable'
                    : `${formatNumber(collection.count)} ${collection.count === 1 ? 'object' : 'objects'}`}
                </p>
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => onCollectionClick(collection)}
                  className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-white bg-blue-600 hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
                >
                  View Objects
                </button>
                <button
                  onClick={() => handleDeleteClick(collection)}
                  className="inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-red-700 bg-red-100 hover:bg-red-200 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-red-500"
                >
                  Delete
                </button>
              </div>
            </div>
            <div className="mt-2">
              <p className="text-xs text-gray-700">Properties: </p>
              <div className="flex flex-wrap gap-2 mt-1">
                {collection.properties.map((prop) => (
                  <span
                    key={prop.name}
                    className="px-2 py-1 bg-gray-100 text-gray-700 text-xs rounded"
                    title={prop.description || prop.name}
                  >
                    {prop.name}
                  </span>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>

      {selectedCollection && (
        <DeleteModal
          isOpen={deleteModalOpen}
          onClose={() => setDeleteModalOpen(false)}
          onDelete={handleDeleteConfirm}
          collectionName={selectedCollection.name}
          warning={selectedCollection.deleteNote ?? deleteWarning(selectedCollection, info)}
        />
      )}

      {createModalOpen && info.createCollection && (
        <CreateCollectionModal
          client={client}
          options={info.createCollection}
          onClose={() => setCreateModalOpen(false)}
          onSuccess={onDeleteSuccess}
        />
      )}
    </div>
  );
}
