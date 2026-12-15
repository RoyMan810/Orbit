cp -a /etc/ufw/after.rules /root/after.rules.m4; cp -a /etc/ufw/after6.rules /root/after6.rules.m4
cat >> /etc/ufw/after.rules <<'X'
# orbit-begin docker-user
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -p tcp -m conntrack --ctorigdstport 8082 ! --ctorigsrc 192.168.56.1 -j DROP
-A DOCKER-USER -p udp -m conntrack --ctorigdstport 8090 ! --ctorigsrc 192.168.56.1 -j DROP
COMMIT
# orbit-end docker-user
X
cat >> /etc/ufw/after6.rules <<'X'
# orbit-begin docker-user
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -p tcp -m conntrack --ctorigdstport 8082 ! --ctorigsrc fd17:625c:f037:2::1 -j DROP
-A DOCKER-USER -p udp -m conntrack --ctorigdstport 8090 ! --ctorigsrc fd17:625c:f037:2::1 -j DROP
COMMIT
# orbit-end docker-user
X
for i in 1 2 3; do ufw reload >/dev/null; echo "reload $i: v4=$(iptables -S DOCKER-USER | grep -c DROP) v6=$(ip6tables -S DOCKER-USER 2>/dev/null | grep -c DROP)"; done
iptables -S FORWARD | grep -c 'DOCKER-USER'
systemctl restart docker; sleep 3; echo "after docker restart: v4=$(iptables -S DOCKER-USER | grep -c DROP) v6=$(ip6tables -S DOCKER-USER | grep -c DROP) fwd-jumps=$(iptables -S FORWARD | grep -c DOCKER-USER)"
iptables --version
