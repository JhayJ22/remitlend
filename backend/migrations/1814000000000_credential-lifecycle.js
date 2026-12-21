export const shorthands = undefined;

export const up = (pgm) => {
  pgm.addColumns('api_keys', {
    audience: { type: 'varchar(50)', notNull: true, default: 'legacy' },
    status: { type: 'varchar(20)', notNull: true, default: 'approved' },
    overlap_until: { type: 'timestamp' },
    approved_by: { type: 'varchar(255)' },
    requested_by: { type: 'varchar(255)' },
  });

  pgm.addConstraint('api_keys', 'api_keys_audience_check', {
    check: "audience IN ('api', 'worker', 'webhook', 'legacy')",
  });
  pgm.addConstraint('api_keys', 'api_keys_status_check', {
    check: "status IN ('requested', 'approved', 'suspended', 'rotated', 'revoked')",
  });
  pgm.createIndex('api_keys', ['owner', 'status']);

  pgm.createTable('credential_requests', {
    id: 'id',
    owner: { type: 'varchar(255)', notNull: true },
    audience: { type: 'varchar(50)', notNull: true },
    scopes: { type: 'text[]', notNull: true },
    expires_at: { type: 'timestamp', notNull: true },
    status: { type: 'varchar(20)', notNull: true, default: 'requested' },
    requested_by: { type: 'varchar(255)', notNull: true },
    approved_by: { type: 'varchar(255)' },
    justification: { type: 'text' },
    credential_id: { type: 'integer' },
    created_at: { type: 'timestamp', notNull: true, default: pgm.func('current_timestamp') },
  });
  pgm.addConstraint('credential_requests', 'credential_requests_audience_check', {
    check: "audience IN ('api', 'worker', 'webhook', 'legacy')",
  });
  pgm.addConstraint('credential_requests', 'credential_requests_status_check', {
    check: "status IN ('requested', 'approved', 'rejected')",
  });
  pgm.createIndex('credential_requests', ['owner', 'status']);

  pgm.createTable('credential_state_events', {
    id: 'id',
    api_key_id: { type: 'integer' },
    credential_request_id: { type: 'integer' },
    owner: { type: 'varchar(255)', notNull: true },
    actor: { type: 'varchar(255)', notNull: true },
    action: { type: 'varchar(255)', notNull: true },
    from_status: { type: 'varchar(20)' },
    to_status: { type: 'varchar(20)', notNull: true },
    audience: { type: 'varchar(50)', notNull: true },
    scopes: { type: 'text[]', notNull: true, default: '{}' },
    metadata: { type: 'jsonb', notNull: false },
    created_at: { type: 'timestamp', notNull: true, default: pgm.func('current_timestamp') },
  });
  pgm.createIndex('credential_state_events', ['api_key_id', 'id']);
  pgm.createIndex('credential_state_events', ['credential_request_id', 'id']);
  pgm.createIndex('credential_state_events', ['owner', 'created_at']);
};

export const down = (pgm) => {
  pgm.dropTable('credential_state_events');
  pgm.dropTable('credential_requests');
  pgm.dropIndex('api_keys', ['owner', 'status']);
  pgm.dropConstraint('api_keys', 'api_keys_status_check');
  pgm.dropConstraint('api_keys', 'api_keys_audience_check');
  pgm.dropColumns('api_keys', [
    'audience',
    'status',
    'overlap_until',
    'approved_by',
    'requested_by',
  ]);
};
