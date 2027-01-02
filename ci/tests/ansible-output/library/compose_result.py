#!/usr/bin/python
# What community.docker.docker_compose_v2 returns, as far as kayra's output reads it: a project whose
# `init` ran once and is done, whose `web` waits for it, and the containers Compose would start.
from ansible.module_utils.basic import AnsibleModule


def container(service, state, depends_on=""):
    return {"Name": "shop-%s-1" % service, "Service": service, "State": state, "ExitCode": 0,
            "Labels": {"com.docker.compose.depends_on": depends_on}}


def main():
    module = AnsibleModule(argument_spec={"starts": {"type": "list", "elements": "str", "required": True}}, supports_check_mode=True)
    starts = module.params["starts"]
    module.exit_json(
        changed=bool(starts),
        actions=[{"what": "container", "id": "shop-%s-1" % service, "status": "Starting"} for service in starts],
        containers=[
            container("init", "exited"),
            container("db", "exited" if "db" in starts else "running"),
            container("web", "running", "init:service_completed_successfully:false,db:service_started:false"),
        ],
    )


if __name__ == "__main__":
    main()
