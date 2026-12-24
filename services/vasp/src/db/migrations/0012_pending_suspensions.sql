CREATE UNIQUE INDEX one_pending_suspension ON requests(resource)
  WHERE kind = 'suspend' AND outcome IS NULL;
