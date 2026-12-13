SELECT list_id, title, line_count, tracked_unit_count, list_version, changed_at
     FROM discovery_saved_list_picker
     WHERE owner_account_id = $1
       AND lifecycle = 'active'
     ORDER BY changed_at DESC, list_id DESC
     LIMIT $2
