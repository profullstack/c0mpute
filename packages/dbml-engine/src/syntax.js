/** A DBML cheat sheet for agents. Full reference: https://dbml.dbdiagram.io/docs */
export const SYNTAX = `# DBML cheat sheet (full docs: https://dbml.dbdiagram.io/docs)

Project shop {
  database_type: 'PostgreSQL'
  Note: 'Optional project note'
}

Table users as U {                      // alias U is optional
  id integer [pk, increment]            // column settings go in [ ]
  email varchar(255) [unique, not null]
  role user_role [default: 'member']    // enum type
  created_at timestamp [default: \`now()\`] // backticks = SQL expression
  Note: 'Table note'
}

Table orders {
  id bigint [pk]
  user_id integer [not null, ref: > users.id]   // inline ref: many orders -> one user
  total numeric(12,2) [not null, note: 'cents are safer']
  status varchar
  created_at timestamp

  Indexes {
    user_id                                 // single column
    (user_id, created_at) [name: 'ix_orders_user_created']
    status [type: hash]
    (id, user_id) [unique]
  }
}

Table order_items {
  order_id bigint [ref: > orders.id]
  product_id integer
  qty integer [not null, default: 1]
  Indexes { (order_id, product_id) [pk] }   // composite primary key
}

Table products {
  id integer [pk]
  name varchar [not null]
}

Table invoices {
  id bigint [pk]
  order_id bigint [not null]
  user_id integer [not null]
  Indexes { (order_id, user_id) [unique] }
}

// Standalone refs. > many-to-one, < one-to-many, - one-to-one, <> many-to-many
Ref: order_items.product_id > products.id [delete: cascade, update: no action]
Ref fk_name: invoices.(order_id, user_id) - orders.(id, user_id)

Enum user_role {
  admin
  member [note: 'default']
}

TableGroup billing {
  orders
  order_items
}

Schemas: write schema.table (e.g. Table auth.users { ... }); the default is public.

Column settings: pk, primary key, null, not null, unique, increment, default: <value>, note: '...', ref: <rel> <table>.<column>
Index settings: pk, unique, name: '...', type: btree|hash, note: '...'
Ref settings: delete|update: cascade | restrict | set null | set default | no action
`;
