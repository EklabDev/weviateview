import React from 'react';
import type { CollectionInfo, Row } from '../lib/db';

export type ColumnDef = {
  key: string;
  label: string;
  dataType?: string[];
  sortable?: boolean;
  render?: (value: unknown, row?: TableData) => React.ReactNode;
};

type TableData = Record<string, unknown> & { _additional?: Row['_additional'] };

const IMAGE_SIGNATURES: [string, string][] = [
  ['iVBORw0KGgo', 'image/png'],
  ['/9j/', 'image/jpeg'],
  ['R0lGOD', 'image/gif'],
  ['UklGR', 'image/webp'],
];

/** Shows a stored blob as a picture when its first bytes are those of an image. */
function Blob({ base64 }: { base64: string }) {
  // Sent instead of the content when it is too large for a table.
  if (base64.startsWith('size:')) {
    return <span className="text-gray-600">binary, {(Number(base64.slice(5)) / 1024 / 1024).toFixed(1)} MB</span>;
  }
  const type = IMAGE_SIGNATURES.find(([start]) => base64.startsWith(start))?.[1];
  if (type) return <img src={`data:${type};base64,${base64}`} alt="" className="h-16 max-w-32 object-contain" />;
  return <span className="text-gray-600">binary, {Math.round((base64.length * 3) / 4 / 1024)} KB</span>;
}

/** The ID column followed by one column per property. */
export function propertyColumns(collection: CollectionInfo, sortable = false): ColumnDef[] {
  return [
    { key: '_id', label: 'id', render: (_value, row) => row?._additional?.id ?? '' },
    ...collection.properties.map((prop) => ({
      key: prop.name,
      label: prop.name,
      dataType: prop.dataType,
      sortable: sortable && prop.sortable !== false && !prop.name.startsWith('_') && !/\[\]$|^(json|blob)$/.test(prop.dataType[0]),
    })),
  ];
}

type DynamicTableProps = {
  columns: ColumnDef[];
  data: TableData[];
  loading?: boolean;
  error?: string;
  onSort?: (columnKey: string) => void;
  sortConfig?: {
    key: string;
    direction: 'asc' | 'desc';
  } | null;
  selectionMode?: boolean;
  selectedIds?: Set<string>;
  onSelect?: (id: string) => void;
  onRowClick?: (row: TableData) => void;
};

export const DynamicTable: React.FC<DynamicTableProps> = ({
  columns,
  data,
  loading = false,
  error,
  onSort,
  sortConfig,
  selectionMode = false,
  selectedIds = new Set(),
  onSelect,
  onRowClick,
}) => {
  if (loading) {
    return <div>Loading...</div>;
  }

  if (error) {
    return <div>Error: {error}</div>;
  }

  const getSortIcon = (columnKey: string) => {
    const column = columns.find((col) => col.key === columnKey);
    if (!column?.sortable) {
      return null;
    }

    if (sortConfig?.key !== columnKey) {
      return <span className="text-gray-400">↕</span>;
    }
    return sortConfig.direction === 'asc' ? <span>↑</span> : <span>↓</span>;
  };

  const renderCell = (row: TableData, column: ColumnDef) => {
    const value = row[column.key];
    if (column.render) {
      // Pass both value and row to render function for flexibility
      return column.render(value, row);
    }
    if (value === null || value === undefined) {
      return '';
    }
    if (column.dataType?.[0] === 'blob' && typeof value === 'string') {
      return <Blob base64={value} />;
    }
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  };

  return (
    <div className="overflow-x-auto text-gray-900">
      <table className="min-w-full divide-y divide-gray-200">
        <thead className="bg-gray-50">
          <tr>
            {selectionMode && (
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-900 uppercase tracking-wider">
                Select
              </th>
            )}
            {columns.map((column) => (
              <th
                key={column.key}
                onClick={() => column.sortable && onSort?.(column.key)}
                className={`px-6 py-3 text-left text-xs font-medium text-gray-900 uppercase tracking-wider ${
                  column.sortable ? 'cursor-pointer hover:bg-gray-100' : ''
                }`}
                title={column.dataType ? `Type: ${column.dataType[0]}` : undefined}
              >
                <div className="flex items-center gap-1">
                  {column.label}
                  {getSortIcon(column.key)}
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="bg-white divide-y divide-gray-200">
          {data.map((row, rowIndex) => (
            <tr
              key={rowIndex}
              onClick={() => !selectionMode && onRowClick?.(row)}
              className={!selectionMode && onRowClick ? 'cursor-pointer hover:bg-gray-50' : ''}
            >
              {selectionMode && (
                <td className="px-6 py-4 whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={row._additional?.id ? selectedIds.has(row._additional.id) : false}
                    onChange={() => row._additional?.id && onSelect?.(row._additional.id)}
                  />
                </td>
              )}
              {columns.map((column) => (
                <td key={column.key} className="px-6 py-4 whitespace-nowrap text-sm text-gray-900">
                  {renderCell(row, column)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
