"""Resume saved evaluation work after each MeshScope worker starts."""
def post_worker_init(worker):
    from app import correction_evaluations
    correction_evaluations.wake()


def worker_exit(server, worker):
    from app import alignment_suggestions
    alignment_suggestions.shutdown()
