BEGIN;

CREATE TYPE ticket_status AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');
CREATE TYPE ticket_priority AS ENUM ('LOW', 'NORMAL', 'HIGH', 'URGENT');

CREATE TABLE support_tickets (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  collection_id UUID NOT NULL,
  number VARCHAR(32) NOT NULL CHECK (number ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
  title VARCHAR(120) NOT NULL,
  description VARCHAR(1000) NOT NULL,
  status ticket_status NOT NULL DEFAULT 'OPEN',
  priority ticket_priority NOT NULL DEFAULT 'NORMAL',
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL,
  CONSTRAINT support_tickets_pkey PRIMARY KEY (id),
  CONSTRAINT support_tickets_collection_id_fkey FOREIGN KEY (collection_id)
    REFERENCES knowledge_collections(id) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX support_tickets_collection_id_number_key ON support_tickets(collection_id, number);
CREATE INDEX support_tickets_collection_id_created_at_id_idx ON support_tickets(collection_id, created_at, id);

COMMIT;
