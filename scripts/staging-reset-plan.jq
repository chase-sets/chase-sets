# Only root context resources may be deleted and then recreated on the verified cluster.
def context_resource:
  .mode == "managed" and .module_address == null and .previous_address == null and
  .deposed == null and .change.importing == null and .change.actions == [$action] and
  (if .type == "terraform_data" then
     .name == "context_database_grants" or .name == "wake_listener_database_grants"
   else
     (if $action == "delete" then .change.before else .change.after end) as $values |
     $values.cluster_id == $id and
     ((.name == "contexts" and
       (.type == "digitalocean_database_db" or .type == "digitalocean_database_user" or
        .type == "digitalocean_database_connection_pool")) or
      (.type == "digitalocean_database_user" and .name == "wake_listeners"))
   end);

def retained_cluster:
  [.resource_changes[] | select(.type == "digitalocean_database_cluster")] |
  length == 1 and (.[0] | .address == "digitalocean_database_cluster.postgres[0]" and
    .mode == "managed" and .change.actions == ["no-op"] and
    .change.before.id == $id and .change.after.id == $id);

# Targeted destroy plans can be incomplete. The subsequent full plan cannot.
[.resource_changes[] | select(.change.actions != ["no-op"])] as $changes |
.errored == false and ($id | length > 0) and
($action == "delete" or ($action == "create" and .complete == true and retained_cluster)) and
any($changes[]; .type == "digitalocean_database_db") and all($changes[]; context_resource)
