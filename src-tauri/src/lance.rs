//! LanceDB runs inside this process and has no HTTP API, so its adapter calls in here.
use std::{error::Error, path::Path, sync::Arc};

use arrow_array::{
    cast::AsArray, Array, ArrayRef, Float32Array, RecordBatch, StringArray,
};
use arrow_cast::cast;
use arrow_schema::{DataType, Field, Schema, TimeUnit};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use futures::TryStreamExt;
use lancedb::{
    query::{ExecutableQuery, QueryBase, Select},
    Connection, Table,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

/// Larger values are reported by size only, so that a page of images stays responsive.
const MAX_BLOB: usize = 1024 * 1024;
const VECTOR: &str = "vector";

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

#[derive(Deserialize)]
pub struct Request {
    path: String,
    #[serde(default)]
    table: String,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Action {
    Tables,
    Rows { filter: Option<String>, limit: usize, offset: usize },
    Nearest { column: String, vector: Vec<f32>, limit: usize },
    Vector { column: String, filter: String },
    Add { row: Map<String, Value> },
    /// `changes` pairs a column with an SQL expression.
    Update { filter: String, changes: Vec<(String, String)> },
    Delete { filter: String },
    #[serde(rename_all = "camelCase")]
    Create { fields: Vec<NewField>, vector_size: Option<i32> },
    Drop,
}

#[derive(Deserialize)]
struct NewField {
    name: String,
    r#type: String,
}

#[derive(Serialize)]
struct TableInfo {
    name: String,
    count: usize,
    fields: Vec<FieldInfo>,
}

#[derive(Serialize)]
struct FieldInfo {
    name: String,
    r#type: String,
    /// Set for vector columns only.
    dimensions: Option<i32>,
}

#[tauri::command]
pub async fn lance_request(request: Request) -> std::result::Result<Value, String> {
    run(request).await
}

pub async fn run(request: Request) -> std::result::Result<Value, String> {
    execute(request).await.map_err(|e| e.to_string())
}

fn dimensions(data_type: &DataType) -> Option<i32> {
    match data_type {
        DataType::FixedSizeList(item, size) if item.data_type().is_floating() => Some(*size),
        _ => None,
    }
}

/// Maps an Arrow type to the names used by the interface; others keep their Arrow name.
fn type_name(data_type: &DataType) -> String {
    match data_type {
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => "text".into(),
        t if t.is_integer() => "int".into(),
        t if t.is_floating() => "number".into(),
        DataType::Boolean => "boolean".into(),
        DataType::Binary | DataType::LargeBinary | DataType::BinaryView => "blob".into(),
        DataType::Timestamp(..) => "date".into(),
        DataType::List(item) | DataType::LargeList(item) => match type_name(item.data_type()).as_str() {
            name @ ("text" | "int" | "number" | "boolean") => format!("{name}[]"),
            _ => "json".into(),
        },
        DataType::Struct(_) | DataType::FixedSizeList(..) | DataType::Map(..) => "json".into(),
        other => other.to_string().to_lowercase(),
    }
}

fn new_type(name: &str) -> Result<DataType> {
    let list = |item| DataType::List(Arc::new(Field::new("item", item, true)));
    Ok(match name {
        "text" => DataType::Utf8,
        "int" => DataType::Int64,
        "number" => DataType::Float64,
        "boolean" => DataType::Boolean,
        "date" => DataType::Timestamp(TimeUnit::Microsecond, Some("+00:00".into())),
        "blob" => DataType::Binary,
        "text[]" => list(DataType::Utf8),
        "int[]" => list(DataType::Int64),
        "number[]" => list(DataType::Float64),
        other => return Err(format!("Unknown type: {other}").into()),
    })
}

/// Every column except vectors, which are long and mean little on screen.
fn visible_columns(schema: &Schema) -> Vec<String> {
    let visible = schema.fields().iter().filter(|f| dimensions(f.data_type()).is_none());
    visible.map(|f| f.name().clone()).collect()
}

/// Binary as base64, or as `size:<bytes>` when too large; JSON output would otherwise be hex.
fn encode_binary(array: &ArrayRef) -> Result<ArrayRef> {
    let binary = cast(array, &DataType::LargeBinary)?;
    let encoded = binary.as_binary::<i64>().iter().map(|value| {
        value.map(|bytes| match bytes.len() {
            size if size > MAX_BLOB => format!("size:{size}"),
            _ => BASE64.encode(bytes),
        })
    });
    Ok(Arc::new(encoded.collect::<StringArray>()))
}

fn to_json(batches: Vec<RecordBatch>) -> Result<Value> {
    let mut rows = Vec::new();
    for batch in batches {
        let mut columns: Vec<(String, ArrayRef)> = Vec::new();
        for (field, column) in batch.schema().fields().iter().zip(batch.columns()) {
            let column = match field.data_type() {
                DataType::Binary | DataType::LargeBinary | DataType::BinaryView => encode_binary(column)?,
                // As text, because JavaScript cannot hold every 64-bit ID.
                DataType::UInt64 if field.name() == "_rowid" => cast(column, &DataType::Utf8)?,
                _ => column.clone(),
            };
            columns.push((field.name().clone(), column));
        }
        let batch = RecordBatch::try_from_iter_with_nullable(columns.into_iter().map(|(n, c)| (n, c, true)))?;
        let mut writer = arrow_json::ArrayWriter::new(Vec::new());
        writer.write(&batch)?;
        writer.finish()?;
        let bytes = writer.into_inner();
        if !bytes.is_empty() {
            rows.extend(serde_json::from_slice::<Vec<Value>>(&bytes)?);
        }
    }
    Ok(Value::Array(rows))
}

/// Builds a one-row batch, taking binary values as base64.
fn to_batch(schema: Arc<Schema>, mut row: Map<String, Value>) -> Result<RecordBatch> {
    if let Some(unknown) = row.keys().find(|name| schema.field_with_name(name).is_err()) {
        return Err(format!("The table has no column named {unknown}").into());
    }
    for field in schema.fields() {
        if type_name(field.data_type()) == "blob" {
            if let Some(Value::String(text)) = row.get_mut(field.name()) {
                // The Arrow JSON reader expects hexadecimal.
                *text = BASE64.decode(&*text)?.iter().map(|b| format!("{b:02x}")).collect();
            }
        }
    }
    let mut decoder = arrow_json::ReaderBuilder::new(schema).build_decoder()?;
    decoder.serialize(&[row])?;
    decoder.flush()?.ok_or_else(|| "Nothing to add".into())
}

async fn table_info(connection: &Connection, name: String) -> Result<TableInfo> {
    let table = connection.open_table(&name).execute().await?;
    let schema = table.schema().await?;
    let fields = schema.fields().iter().map(|f| FieldInfo {
        name: f.name().clone(),
        r#type: type_name(f.data_type()),
        dimensions: dimensions(f.data_type()),
    });
    Ok(TableInfo { count: table.count_rows(None).await?, fields: fields.collect(), name })
}

async fn read_vector(table: &Table, column: &str, filter: &str) -> Result<Option<Vec<f32>>> {
    let query = table.query().only_if(filter).limit(1).select(Select::columns(&[column]));
    let batches: Vec<RecordBatch> = query.execute().await?.try_collect().await?;
    let Some(batch) = batches.iter().find(|b| b.num_rows() > 0) else { return Ok(None) };
    let list = batch.column(0).as_fixed_size_list();
    if list.is_null(0) {
        return Ok(None);
    }
    let values = cast(&list.value(0), &DataType::Float32)?;
    let values = values.as_any().downcast_ref::<Float32Array>().ok_or("Unexpected vector type")?;
    Ok(Some(values.values().to_vec()))
}

async fn execute(request: Request) -> Result<Value> {
    // Opening a missing folder would create it, turning a typo into an empty database.
    if !Path::new(&request.path).is_dir() {
        return Err(format!("There is no folder at {}", request.path).into());
    }
    let connection = lancedb::connect(&request.path).execute().await?;
    let open = || connection.open_table(&request.table).execute();

    Ok(match request.action {
        Action::Tables => {
            let mut tables = Vec::new();
            for name in connection.table_names().execute().await? {
                tables.push(table_info(&connection, name).await?);
            }
            json!(tables)
        }
        Action::Rows { filter, limit, offset } => {
            let table = open().await?;
            let columns = visible_columns(&*table.schema().await?);
            let mut query = table.query().with_row_id().limit(limit).offset(offset);
            query = query.select(Select::columns(&columns));
            if let Some(filter) = filter {
                query = query.only_if(filter);
            }
            to_json(query.execute().await?.try_collect().await?)?
        }
        Action::Nearest { column, vector, limit } => {
            let table = open().await?;
            let mut columns = visible_columns(&*table.schema().await?);
            columns.push("_distance".into());
            let query = table.query().nearest_to(vector)?.column(&column);
            let query = query.with_row_id().limit(limit).select(Select::columns(&columns));
            to_json(query.execute().await?.try_collect().await?)?
        }
        Action::Vector { column, filter } => json!(read_vector(&open().await?, &column, &filter).await?),
        Action::Add { row } => {
            let table = open().await?;
            let batch = to_batch(table.schema().await?, row)?;
            table.add(batch).execute().await?;
            Value::Null
        }
        Action::Update { filter, changes } => {
            let mut update = open().await?.update().only_if(filter);
            for (column, expression) in changes {
                update = update.column(column, expression);
            }
            if update.execute().await?.rows_updated == 0 {
                return Err("This row has changed or been removed since it was loaded. Refresh and try again.".into());
            }
            Value::Null
        }
        Action::Delete { filter } => {
            open().await?.delete(filter.as_str()).await?;
            Value::Null
        }
        Action::Create { fields, vector_size } => {
            let mut columns = Vec::new();
            for field in fields {
                columns.push(Field::new(field.name, new_type(&field.r#type)?, true));
            }
            if let Some(size) = vector_size {
                let item = Arc::new(Field::new("item", DataType::Float32, true));
                columns.push(Field::new(VECTOR, DataType::FixedSizeList(item, size), true));
            }
            let schema = Arc::new(Schema::new(columns));
            connection.create_empty_table(&request.table, schema).execute().await?;
            Value::Null
        }
        Action::Drop => {
            connection.drop_table(&request.table, &[]).await?;
            Value::Null
        }
    })
}
