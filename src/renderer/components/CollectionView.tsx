import { useState, useEffect, useCallback, useRef } from 'react';
import type { CollectionInfo, DatabaseClient, ProviderInfo, Row, SortConfig } from '../lib/db';
import { DynamicTable, propertyColumns } from './DynamicTable';
import { DeleteObjectsModal } from './DeleteObjectsModal';
import { ObjectModal } from './ObjectModal';

interface CollectionViewProps {
  client: DatabaseClient;
  collection: CollectionInfo;
  info: ProviderInfo;
  onBack: () => void;
  /** Called after objects change, since counts and inferred properties may differ. */
  onChanged: () => void;
}

const OBJECTS_PER_PAGE = 250;

export function CollectionView({ client, collection, info, onBack, onChanged }: CollectionViewProps) {
  const [data, setData] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sortConfig, setSortConfig] = useState<SortConfig | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [editingObjectId, setEditingObjectId] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<unknown | null>(null);
  const topRef = useRef<HTMLDivElement>(null);

  const scrollToTop = () => {
    topRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  const fetchData = useCallback(
    async (loadMore = false) => {
      if (!loadMore) {
        setLoading(true);
        setData([]);
      } else {
        setLoadingMore(true);
      }

      try {
        const page = await client.getPage(collection, {
          limit: OBJECTS_PER_PAGE,
          cursor: loadMore ? nextCursor : undefined,
          sort: sortConfig ?? undefined,
        });
        setData((prevData) => (loadMore ? [...prevData, ...page.rows] : page.rows));
        setNextCursor(page.next);
        setError(null);
      } catch (err) {
        console.error('Error in CollectionView:', err);
        setError(err instanceof Error ? err.message : 'Failed to fetch data');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [client, collection, sortConfig, nextCursor],
  );

  useEffect(() => {
    fetchData(false);
  }, [sortConfig]);

  const handleLoadMore = () => {
    fetchData(true);
  };

  const handleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleDeleteClick = () => {
    if (selectionMode) {
      if (selectedIds.size > 0) {
        setDeleteModalOpen(true);
      } else {
        setSelectionMode(false);
      }
    } else {
      setSelectionMode(true);
    }
  };

  const handleDeleteConfirm = async () => {
    try {
      setLoading(true);
      await client.deleteObjects(collection, Array.from(selectedIds));
      setDeleteModalOpen(false);
      setSelectionMode(false);
      setSelectedIds(new Set());
      onChanged();
      await fetchData();
    } catch (err) {
      console.error('Error deleting objects:', err);
      setError(err instanceof Error ? err.message : 'Failed to delete objects');
    } finally {
      setLoading(false);
    }
  };

  const handleCancelSelection = () => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  };

  if (error) {
    return (
      <div className="p-4 bg-red-50 border border-red-200 rounded">
        <p className="text-red-700">{error}</p>
        <button onClick={onBack} className="mt-2 text-blue-600 hover:text-blue-800">
          ← Back to Collections
        </button>
      </div>
    );
  }

  if (loading && data.length === 0) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-lg">Loading...</div>
      </div>
    );
  }

  const columns = propertyColumns(collection, info.sortable);

  const handleSort = (columnKey: string) => {
    setSortConfig((current) => {
      if (current?.property === columnKey) {
        if (current.order === 'desc') {
          return { property: columnKey, order: 'asc' };
        }
        return null;
      }
      return { property: columnKey, order: 'desc' };
    });
  };

  const handleSaved = () => {
    onChanged();
    fetchData();
  };

  return (
    <div className="space-y-4 text-gray-900">
      <div className="flex justify-between items-center">
        <button onClick={onBack} className="text-blue-600 hover:text-blue-800">
          ← Back to Collections
        </button>
        <div className="flex gap-2">
          <button
            onClick={() => fetchData()}
            className="px-4 py-2 bg-gray-200 text-gray-700 rounded-md hover:bg-gray-300 flex items-center gap-2"
            title="Refresh objects list"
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
          {collection.canCreate && (
            <button
              onClick={() => setCreateModalOpen(true)}
              className="px-4 py-2 bg-green-600 text-white rounded-md hover:bg-green-700"
            >
              + Create Object
            </button>
          )}
          <button
            onClick={handleDeleteClick}
            className={`px-4 py-2 rounded-md ${
              selectionMode && selectedIds.size > 0
                ? 'bg-red-600 hover:bg-red-700 text-white'
                : 'bg-red-100 text-red-700 hover:bg-red-200'
            }`}
          >
            {selectionMode ? `Delete (${selectedIds.size})` : 'Delete'}
          </button>
          {selectionMode && (
            <button
              onClick={handleCancelSelection}
              className="px-4 py-2 bg-gray-200 text-gray-700 rounded-md hover:bg-gray-300"
            >
              Cancel
            </button>
          )}
        </div>
      </div>

      <div ref={topRef}></div>

      <DynamicTable
        columns={columns}
        data={data}
        loading={loading}
        error={error || undefined}
        onSort={handleSort}
        sortConfig={
          sortConfig
            ? {
                key: sortConfig.property,
                direction: sortConfig.order,
              }
            : null
        }
        selectionMode={selectionMode}
        selectedIds={selectedIds}
        onSelect={handleSelect}
        onRowClick={(row) => setEditingObjectId(row._additional?.id ?? null)}
      />

      {nextCursor !== null && (
        <div className="flex justify-center gap-4">
          <button
            onClick={handleLoadMore}
            disabled={loadingMore}
            className="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50"
          >
            {loadingMore ? 'Loading...' : 'Load More'}
          </button>
          <button
            onClick={scrollToTop}
            className="px-4 py-2 bg-gray-200 text-gray-700 rounded-md hover:bg-gray-300"
          >
            ↑ Top
          </button>
        </div>
      )}

      <DeleteObjectsModal
        isOpen={deleteModalOpen}
        onClose={() => setDeleteModalOpen(false)}
        onDelete={handleDeleteConfirm}
        selectedCount={selectedIds.size}
        warning={
          collection.linked && info.keepsDanglingLinks
            ? 'Relationships that point to these objects are not deleted, and will lead nowhere.'
            : collection.kind === 'node'
              ? 'All relationships attached to these nodes are deleted too.'
              : undefined
        }
      />

      {createModalOpen && (
        <ObjectModal
          client={client}
          collection={collection}
          onClose={() => setCreateModalOpen(false)}
          onSuccess={handleSaved}
        />
      )}

      {editingObjectId && (
        <ObjectModal
          client={client}
          collection={collection}
          objectId={editingObjectId}
          onClose={() => setEditingObjectId(null)}
          onSuccess={handleSaved}
        />
      )}
    </div>
  );
}
