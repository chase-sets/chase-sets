SELECT revision.projection_revision,
       generation.active_generation,
       generation.rebuilding_generation,
       generation.state
FROM event_projection_group_revisions AS revision
JOIN event_projection_group_generations AS generation
  USING (target_context_name, projection_name)
WHERE revision.target_context_name = $1
  AND revision.projection_name = $2
FOR SHARE OF generation, revision
